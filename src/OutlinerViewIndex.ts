import {
	Constructor,
	debounce,
	Editor,
	ExtraButtonComponent,
	ItemView,
	MarkdownFileInfo,
	MarkdownView,
	Menu,
	moment,
	Notice,
	Plugin,
	requireApiVersion,
	TFile,
	TFolder,
	View,
	type ViewState,
	Workspace,
	WorkspaceLeaf,
} from "obsidian";
import { around } from "monkey-around";
import {
	isEmebeddedLeaf,
	OUTLINER_EDITOR_VIEW_ID,
	OutlinerEditorView,
} from "./OutlinerEditorView";

import { KeepRangeVisible } from "./cm/KeepRangeVisible";
import { CalculateRangeForZooming } from "./cm/CalculateRangeForZooming";
import "./less/global.less";
import { EmbeddedEditor } from "./components/embed/EmbeddedEditor";
import { copyLink } from "./utils/utils";
import { EmbeddedRender } from "./components/embed/EmbeddedRender";
import { createMarkRendererPlugin } from "./cm/TextFragmentStartEndMarker";
import {
	DEFAULT_SETTINGS,
	OutlinerViewSettings,
	OutlinerViewSettingTab,
} from "./OutlinerViewSettings";
import { RenderNavigationHeader } from "./cm/SplitAsNotebook";
import { getAllSectionsRangeAndName } from "./cm/utils/getRangeBetweenNextMark";
import { zoomStateField } from "./cm/VisibleRangeController";
import { initSectionFeature } from "./utils/sectionFeature";
import { createSectionLineRender } from "./cm/RenderSectionLine";
import { DragDropManager } from "./components/drag-n-drop/dragDropManager";
import { pluginInfoField } from "./cm/pluginInfo";
import { guardTextFileViews, guardWriteData } from "./utils/safeModify";

const FRONT_MATTER_KEY = "outliner";

class TaskQueue {
	private queue: (() => void)[] = [];
	private isProcessing = false;

	enqueue(task: () => void) {
		this.queue.push(task);
		this.processQueue();
	}

	private processQueue = debounce(() => {
		if (this.isProcessing || this.queue.length === 0) return;
		this.isProcessing = true;

		const task = this.queue.shift();
		task?.();

		this.isProcessing = false;
		this.processQueue();
	}, 100); // Adjust the debounce time as needed
}

export default class OutlinerViewPlugin extends Plugin {
	outlinerFileModes: Record<string, string> = {};
	settings: OutlinerViewSettings = DEFAULT_SETTINGS;

	calculateRangeForZooming = new CalculateRangeForZooming();
	KeepOnlyZoomedContentVisible = new KeepRangeVisible();

	sectionTabsNavigation = new RenderNavigationHeader(this);
	dragDropManager = new DragDropManager(this);
	taskQueue = new TaskQueue();

	// backlinkComponent: any;

	async onload() {
		await this.loadSettings();
		this.sectionTabsNavigation.onload();
		this.settings.dragAndDrop && this.dragDropManager.onload();
		this.addSettingTab(new OutlinerViewSettingTab(this.app, this));

		this.registerView(
			OUTLINER_EDITOR_VIEW_ID,
			(leaf) => new OutlinerEditorView(leaf, this) as View
		);
		this.registerEditorExtension([
			createMarkRendererPlugin(),
			pluginInfoField.init((state) => ({ plugin: this })),
		]);

		this.registerRibbons();

		this.register(guardTextFileViews());
		this.patchMarkdownView(this);
		await this.noteAsNotebook();

		this.patchEmbedView();
		this.patchWorkspaceLeaf();
		this.patchItemView();
		this.patchBacklinks();
		this.initOutlinerView();

		this.registerMenu();
		this.registerCommands();

		// this.patchInlinePreview();
		// this.app.workspace.onLayoutReady(() => {
		// 	// document.body.toggleClass(
		// 	// 	"outliner-paper-layout",
		// 	// 	this.settings.paperLayout
		// 	// );
		// 	// document.body.toggleClass('outliner-bold-text', this.settings.boldText);
		// });
	}

	onunload() {
		this.dragDropManager.unload();
		this.settings.noteAsNotebook &&
			document.body
				.findAll(".hide-sections-tabs")
				.forEach((el) => el.toggleClass("hide-sections-tabs", false));
		document.body.toggleClass("omd-change-section-btns-order", false);
		document.body.toggleClass("outliner-paper-layout", false);
		document.body.toggleClass("omd-hide-empty-section-header", false);

		Promise.all(
			this.app.workspace
				.getLeavesOfType(OUTLINER_EDITOR_VIEW_ID)
				.map((leaf) => {
					this.outlinerFileModes[(leaf as any).id] = "markdown";
					return this.setMarkdownView(leaf);
				})
		).then(() => {
			super.unload();
		});
	}

	async noteAsNotebook() {
		if (!this.settings.noteAsNotebook) return;
		initSectionFeature(this);
		this.registerEditorExtension([
			this.sectionTabsNavigation.getExtension(),
			zoomStateField,
			createSectionLineRender(),
		]);
		this.registerHoverLinkSource("outliner-md", {
			display: "Section tab preview",
			defaultMod: true,
		});

		document.body.toggleClass(
			"omd-change-section-btns-order",
			this.settings.showFullBtnAtLeftSide
		);
		document.body.toggleClass(
			"omd-hide-empty-section-header",
			this.settings.autoHideEmptySectionHeader
		);
		await this.initAllMarkdownView();
	}

	registerRibbons() {
		this.addRibbonIcon("list", "New outliner file", async () => {
			const folder = this.app.fileManager.getMarkdownNewFileParent();
			if (!folder) {
				new Notice("No folder to create file in");
				return;
			}
			if (folder) {
				// @ts-ignore
				const newFile = await this.app.vault.create(
					(folder.path ? `${folder.path}/` : "") +
						`outliner-${moment().format("YYYYMMDDHHmmss")}.md`,
					`---\noutliner: true\n---\n\n- `
				);
				await this.app.workspace.getLeaf(true).setViewState({
					type: OUTLINER_EDITOR_VIEW_ID,
					state: {
						file: newFile.path,
					},
					active: true,
				});
			}
		});
	}

	async setMarkdownView(leaf: WorkspaceLeaf, focus = true) {
		// console.log(leaf.view.getState());
		await leaf.setViewState(
			{
				type: "markdown",
				state: leaf.view.getState(),
				popstate: true,
			} as ViewState,
			{ focus }
		);
	}

	initOutlinerView(): void {
		const fileLeaves = this.app.workspace.getLeavesOfType("markdown");
		for (const leaf of fileLeaves) {
			const file = leaf.view.file;
			if (leaf.isDeferred) {
				continue;
			}
			const cache = this.app.metadataCache.getFileCache(file);
			if (cache?.frontmatter && cache.frontmatter[FRONT_MATTER_KEY]) {
				this.outlinerFileModes[leaf.id] = OUTLINER_EDITOR_VIEW_ID;
				this.setOutlinerView(leaf, {
					file: file.path,
				});
			}
		}
	}

	async setOutlinerView(
		leaf: WorkspaceLeaf,
		{
			file,
		}: {
			file: string;
		}
	) {
		await leaf.setViewState({
			type: OUTLINER_EDITOR_VIEW_ID,
			state: { ...leaf.view.getState(), file },
			popstate: true,
		} as ViewState);
	}

	patchMarkdownView(plugin: OutlinerViewPlugin) {
		const markdownViewUninstaller = around(Workspace.prototype, {
			getActiveViewOfType: (next: any) =>
				function (t: any) {
					const result = next.call(this, t);
					if (!result) {
						if (t?.VIEW_TYPE === "markdown") {
							const activeLeaf = this.activeLeaf;
							if (
								activeLeaf?.view instanceof OutlinerEditorView
							) {
								return activeLeaf.view;
							}
						}
					}
					return result;
				},
		});
		this.register(markdownViewUninstaller);

		const patchEditor = (plugin: OutlinerViewPlugin) => {
			const widgetEditorView =
				plugin.app.embedRegistry.embedByExtension.md(
					{
						app: plugin.app,
						containerEl: document.createElement("div"),
					},
					null as unknown as TFile,
					""
					// @ts-expect-error - This is a private method
				) as WidgetEditorView;

			let embedProto = Object.getPrototypeOf(widgetEditorView);
			while (embedProto && !Object.hasOwn(embedProto, "writeData"))
				embedProto = Object.getPrototypeOf(embedProto);
			plugin.register(guardWriteData(embedProto));

			widgetEditorView.editable = true;
			widgetEditorView.showEditor();

			// const editorComponent = widgetEditorView.editor.editorComponent;
			//
			// const livePreviewPlugin = editorComponent.livePreviewPlugin;
			//
			// patchLivePreviewPlugin(livePreviewPlugin, plugin);

			const MarkdownEditor = Object.getPrototypeOf(
				Object.getPrototypeOf(widgetEditorView.editMode!)
			);

			const uninstaller = around(MarkdownEditor.constructor.prototype, {
				triggerClickableToken: (next: any) => {
					return async function (...args: any[]) {
						if (args[0].type === "internal-link") {
							if (
								args[0].displayText &&
								/^o-(.*)?/g.test(args[0].displayText) &&
								!args[0].text.includes("#")
							) {
								const targetString =
									args[0].displayText.replace("readonly", "");
								const file =
									plugin.app.metadataCache.getFirstLinkpathDest(
										args[0].text,
										""
									);

								if (file) {
									const content = await plugin.app.vault.read(
										file
									);
									const blockID = `%%${targetString}%%`;

									const firstMatch = content.indexOf(blockID);
									const nextMatch = content.indexOf(
										blockID,
										firstMatch + 1
									);

									if (firstMatch === -1 || nextMatch === -1)
										return next.apply(this, args);

									const range = [
										firstMatch,
										nextMatch + blockID.length + 1,
									];

									try {
										setTimeout(async () => {
											await plugin.app.workspace
												.getLeaf(args[1])
												.openFile(file, {
													eState: {
														match: {
															content: content,
															matches: [range],
														},
													},
												});
										}, 100);
										return;
									} catch (e) {
										console.error(e);
										return next.apply(this, args);
									}
								}

								return next.apply(this, args);
							}
							return next.apply(this, args);
						}
						return next.apply(this, args);
					};
				},
			});

			this.register(uninstaller);

			widgetEditorView.unload();
		};

		patchEditor(this);
	}

	async initAllMarkdownView() {
		const fileLeaves = this.app.workspace.getLeavesOfType("markdown");
		for (const leaf of fileLeaves) {
			if (leaf.isDeferred) {
				console.log("deferred", leaf.id);
				continue;
			}

			const view = (leaf.view as any).editMode.editor.cm;
			const sections = getAllSectionsRangeAndName({
				state: view.state,
			});
			this.sectionTabsNavigation.showSectionTabs(view, sections);
		}
	}

	patchEmbedView() {
		if (!this.settings.editableBlockEmbeds) return;

		const mdFunction = this.app.embedRegistry.embedByExtension;

		const newMdFunction = (e: any, t: any, n: any) => {
			const fileCache = this.app.metadataCache.getFileCache(t);
			if (
				fileCache?.frontmatter &&
				fileCache.frontmatter["excalidraw-plugin"]
			) {
				return false;
			}

			return new EmbeddedEditor(
				this,
				{
					...e,
					sourcePath: t.path,
				},
				t,
				n
			);
		};

		const renderReadingMode = (e: any, t: any, n: any) => {
			const fileCache = this.app.metadataCache.getFileCache(t);
			if (
				fileCache?.frontmatter &&
				fileCache.frontmatter["excalidraw-plugin"]
			) {
				return false;
			}

			// Allow embedded editor in reading mode without requiring special alt attribute
			// Use EmbeddedEditor instead of EmbeddedRender to avoid loadFile issues
			return new EmbeddedEditor(
				this,
				{
					...e,
					sourcePath: t.path,
				},
				t,
				n
			);
		};

		this.register(
			around(mdFunction, {
				md: (next) => {
					return function (e: any, t: any, n: any) {
						// Check if this container already has an embedded editor to avoid duplicates
						if (e && e.containerEl && e.containerEl.hasClass("has-embedded-editor")) {
							return next.apply(this, [e, t, n]);
						}

						if (e && e.showInline) {
							console.log(this);
							if (t.path.includes(".excalidraw.md"))
								return next.apply(this, [e, t, n]);
							
							// Proceed without requiring special alt attribute

							// Mark container to prevent duplicate processing
							e.containerEl.addClass("has-embedded-editor");

							// Use appropriate function based on display mode
							if (e.displayMode === false) {
								const newResult = newMdFunction(e, t, n);
								if (newResult) {
									return newResult;
								}
							} else if (e.displayMode === undefined) {
								const newResult = renderReadingMode(e, t, n);
								if (newResult) {
									return newResult;
								}
							}
						}

						return next.apply(this, [e, t, n]);
					};
				},
			})
		);
	}

	// private patchInlinePreview() {
	// 	const patchWidget = (plugin: OutlinerViewPlugin, widget: WidgetType) => {
	// 		const uninstaller = around(widget.constructor.prototype, {
	// 			applyTitle: (old: any) => {
	// 				return function (...e: any) {
	// 					const result = old.apply(this, e);
	// 					console.log(this, e);
	// 					return result;
	// 				};
	// 			},
	// 		});
	//
	// 		plugin.register(uninstaller);
	// 	};
	//
	// 	const patchDecoration = (plugin: OutlinerViewPlugin) => {
	// 		const uninstaller = around(Decoration, {
	// 			set(old) {
	// 				return function (a: any, sort?: boolean) {
	// 					if (Array.isArray(a)) {
	// 						for (const item of a) {
	// 							console.log(item.value.widget, item.value);
	// 							// if(item.value.widget && item.value.widget.depth !== undefined) {
	// 							// 	patchWidget(plugin, item.value.widget);
	// 							// 	console.log(item.value.widget);
	// 							// 	uninstaller();
	// 							// }
	// 						}
	// 					}
	// 					return old.call(this, a, sort);
	// 				};
	// 			},
	// 		});
	//
	// 		plugin.register(uninstaller);
	// 	};
	//
	// 	patchDecoration(this);
	// }

	patchWorkspaceLeaf(): void {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;

		// Monkey patch WorkspaceLeaf to open Kanbans with KanbanView by default
		this.register(
			around(WorkspaceLeaf.prototype, {
				// Kanbans can be viewed as markdown or kanban, and we keep track of the mode
				// while the file is open. When the file closes, we no longer need to keep track of it.
				detach(next) {
					return function () {
						const state = this.view?.getState();

						if (
							state?.file &&
							self.outlinerFileModes[this.id || state.file]
						) {
							delete self.outlinerFileModes[
								this.id || state.file
							];
						}

						return next.apply(this);
					};
				},
				// openLinkText(next) {
				// 	return function (linktext: string, sourcePath: string, newLeaf?: boolean | PaneType | undefined, openViewState?: OpenViewState | undefined) {
				// 		console.log('openLinkText', this, linktext, sourcePath, newLeaf, openViewState);
				//
				// 		return next.apply(this, [linktext, sourcePath, newLeaf, openViewState]);
				// 	};
				//
				//
				// },

				setViewState(next) {
					return function (state: ViewState, ...rest: any[]) {
						if (
							// Don't force kanban mode during shutdown
							// @ts-ignore
							self._loaded &&
							// If we have a markdown file
							state.type === "markdown" &&
							state.state?.file &&
							// And the current mode of the file is not set to markdown
							self.outlinerFileModes[
								this.id || state.state.file
							] !== "markdown"
						) {
							// Then check for the kanban frontMatterKey

							const cache = self.app.metadataCache.getCache(
								state.state.file as string
							);

							if (
								cache?.frontmatter &&
								cache.frontmatter[FRONT_MATTER_KEY]
							) {
								const newState = {
									...state,
									type: OUTLINER_EDITOR_VIEW_ID,
									state: {
										...state.state,
									},
								};

								self.outlinerFileModes[
									state.state.file as string
								] = OUTLINER_EDITOR_VIEW_ID;

								return next.apply(this, [newState, ...rest]);
							}
						}

						return next.apply(this, [state, ...rest]);
					};
				},
				getRoot(old) {
					return function () {
						const top = old.call(this);
						return top?.getRoot === this.getRoot
							? top
							: top?.getRoot();
					};
				},
				setPinned(old) {
					return function (pinned: boolean) {
						old.call(this, pinned);
						if (isEmebeddedLeaf(this) && !pinned)
							this.setPinned(true);
					};
				},
			})
		);
	}

	patchItemView() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;
		// Once 0.15.3+ is min. required Obsidian, this can be simplified to View + "onPaneMenu"
		const [cls, method] = View.prototype["onPaneMenu"]
			? [View, "onPaneMenu"]
			: [ItemView, "onMoreOptionsMenu"];
		const uninstaller = around(cls.prototype, {
			[method](old: (menu: Menu, ...args: unknown[]) => void) {
				return function (menu: Menu, ...args: unknown[]) {
					const templifyView =
						this.leaf?.view instanceof OutlinerEditorView;
					const markdownView =
						this.leaf?.view instanceof MarkdownView;

					if (markdownView && !templifyView) {
						const file = this.leaf?.view.file;
						const cache = self.app.metadataCache.getFileCache(file);
						if (
							cache?.frontmatter &&
							cache.frontmatter[FRONT_MATTER_KEY]
						) {
							menu.addItem((item) => {
								item.setIcon("list")
									.setTitle("Open as Outliner View")
									.onClick(async () => {
										self.outlinerFileModes[
											(this.leaf?.view.leaf as any).id ||
												file.path
										] = OUTLINER_EDITOR_VIEW_ID;
										await self.setOutlinerView(
											this.leaf?.view.leaf,
											{
												file: file.path,
											}
										);
									})
									.setSection?.("pane");
							});
						}
					}
					return old.call(this, menu, ...args);
				};
			},
		});
		this.register(uninstaller);
	}

	patchBacklinks() {
		if (!this.settings.editableBacklinks) return;

		const patchBacklinkResultDom = (
			plugin: OutlinerViewPlugin,
			child: any
		) => {
			const resultUninstaller = around(child.constructor.prototype, {
				render: (old) => {
					return function (e: any, b: any) {
						const result = old.call(this, e, b);
						const containerEl =
							this.parentDom.parentDom.el.closest(
								".mod-global-search"
							) ||
							this.parentDom.parentDom.el.closest(
								".internal-query"
							);
						this.isBacklink = !!containerEl;
						if (this.isBacklink) {
							// 初始化点击状态管理属性
							if (!this._clickState) {
								this._clickState = 'idle'; // 'idle', 'focused', 'editing'
								this._lastClickTime = 0;
								this._focused = false;
								
								// 添加状态重置方法
								this._setupBlurListener = () => {
									if (this._blurListener) return; // 避免重复绑定
									
									this._blurListener = (event: MouseEvent) => {
										// 检查点击是否在当前元素外部
										if (!this.el.contains(event.target as Node)) {
											this._resetClickState();
										}
									};
									
									// 延迟绑定，避免立即触发
									setTimeout(() => {
										document.addEventListener('click', this._blurListener, true);
									}, 0);
								};
								
								this._resetClickState = () => {
									this._clickState = 'idle';
									this._focused = false;
									this._lastClickTime = 0;
									this.el.classList.remove('search-result-focused');
									
									// 移除监听器
									if (this._blurListener) {
										document.removeEventListener('click', this._blurListener, true);
										this._blurListener = null;
									}
								};
							}
							return result;
						}

						if (this.embeddedEditor) {
							const firstChild = this.embeddedEditor;
							if (firstChild) {
								(firstChild as EmbeddedEditor).updateEditorRange(
									this.currentRange || {
										from: this.start,
										to: this.end,
									}
								);
								return result;
							}
						} else if (this.parentDom.file) {
							plugin.taskQueue.enqueue(() => {
								if (!this.embeddedEditor) {
									this.embeddedEditor = new EmbeddedEditor(
										plugin,
										{
											sourcePath:
												this.parentDom.file.path,
											app: this.parentDom.app,
											containerEl: this.el,
										},
										this.parentDom.file,
										"",
										{
											from: this.start,
											to: this.end,
										},
										this.content
									);
									this.embeddedEditor.load();
								}
							});
						}

						return result;
					};
				},
				onResultClick: (old) => {
					return function (e: any) {
						// 如果已有嵌入编辑器且不是点击反向链接按钮，不处理
						if (
							this.embeddedEditor &&
							!e.target.closest(".backlink-btn")
						) {
							return;
						}

						// 只有在反向链接中才处理新的点击逻辑
						if (this.isBacklink && !e.target.closest(".backlink-btn")) {
							const currentTime = Date.now();
							const timeSinceLastClick = currentTime - this._lastClickTime;

							// 检测快速双击（< 300ms），完全跳过自定义处理
							if (timeSinceLastClick > 0 && timeSinceLastClick < 300) {
								this._lastClickTime = currentTime;
								return old.call(this, e); // 允许默认双击行为
							}

							// 处理单击逻辑
							if (this._clickState === 'idle') {
								// 第一次点击：聚焦
								e.preventDefault();
								e.stopPropagation();
								
								this._clickState = 'focused';
								this._focused = true;
								this._lastClickTime = currentTime;
								
								// 添加聚焦视觉反馈
								this.el.classList.add('search-result-focused');
								
								// 设置状态重置监听器
								this._setupBlurListener();
								
								return;
							} else if (this._clickState === 'focused') {
								// 第二次点击：检查时间间隔
								if (timeSinceLastClick >= 300) {
									// 不是快速双击，进入编辑模式
									e.preventDefault();
									e.stopPropagation();
									
									this._clickState = 'editing';
									this._lastClickTime = currentTime;
									
									// 移除聚焦样式，准备显示编辑器
									this.el.classList.remove('search-result-focused');
									
									// 创建嵌入编辑器
									plugin.taskQueue.enqueue(() => {
										if (!this.embeddedEditor) {
											this.embeddedEditor = new EmbeddedEditor(
												plugin,
												{
													sourcePath: this.parentDom.file.path,
													app: this.parentDom.app,
													containerEl: this.el,
												},
												this.parentDom.file,
												"",
												{
													from: this.start,
													to: this.end,
												},
												this.content
											);
											this.embeddedEditor.load();
											// 延迟添加动画类名，等待编辑器渲染完成
											setTimeout(() => {
												const editorEl = this.el.querySelector('.markdown-source-view');
												if (editorEl) {
													editorEl.classList.add('editor-loaded');
												}
											}, 100);
										}
									});
									
									return;
								}
							}
						}

						return old.call(this, e);
					};
				},
				showMoreAfter: (old) => {
					return function () {
						const result = old.call(this);
						this.currentRange = {
							from: this.start,
							to: this.end,
						};
						return result;
					};
				},
				showMoreBefore: (old) => {
					return function () {
						const result = old.call(this);
						this.currentRange = {
							from: this.start,
							to: this.end,
						};
						return result;
					};
				},
			});
			this.register(resultUninstaller);

			const parent = child.parent;

			const componentUninstaller = around(parent.constructor.prototype, {
				renderContentMatches: (old) => {
					return function () {
						// Capture current children before re-render
						const oldChildren = Array.from(this?.vChildren?._children || []) as any[];
						const result = old.call(this);
						// After render, check which children remain
						const newChildren = Array.from(this?.vChildren?._children || []) as any[];
						for (let i = 0; i < oldChildren.length; i++) {
							const child: any = oldChildren[i];
							if (child?.embeddedEditor) {
								const stillPresent = newChildren.includes(child);
								const isFocused = !!child.embeddedEditor?.containerEl?.contains?.(document.activeElement as Node);
								// Only unload editors for children that were removed and are not being actively edited
								if (!stillPresent && !isFocused) {
									child.embeddedEditor.unload();
								}
							}
							
							// 清理不再存在的子元素的事件监听器
							if (child && !newChildren.includes(child)) {
								if (child._blurListener) {
									document.removeEventListener('click', child._blurListener, true);
									child._blurListener = null;
								}
								// 重置状态
								if (child._resetClickState) {
									child._resetClickState();
								}
							}
						}
						return result;
					};
				},
			});

			this.register(componentUninstaller);
		};

		const patchSearchDom = async (plugin: OutlinerViewPlugin) => {
			const leaf = this.app.workspace.getLeavesOfType(
				"search"
			)[0] as WorkspaceLeaf;

			if (leaf) {
				if (requireApiVersion("1.7.2")) {
					await leaf?.loadIfDeferred();
				}
			}
			const searchView = leaf.view as any;
			if (!searchView) return false;

			const dom = searchView.dom.constructor;

			const uninstaller = around(dom.prototype, {
				stopLoader(old) {
					return function () {
						old.call(this);

						this?.vChildren?.children?.forEach((child: any) => {
							if (child?.file && !child?.pathEl) {
								if (child.vChildren._children[0]) {
									patchBacklinkResultDom(
										plugin,
										child.vChildren._children[0]
									);
									uninstaller();
									setTimeout(() => {
										child.vChildren.owner.renderContentMatches();
									}, 800);
								}
							}
						});
					};
				},
			});

			this.register(uninstaller);
			return true;
		};

		this.app.workspace.onLayoutReady(async () => {
			const patched = await patchSearchDom(this);
			if (!patched) {
				const evt = this.app.workspace.on("layout-change", async () => {
					const patchedre = await patchSearchDom(this);
					if (patchedre) {
						this.app.workspace.offref(evt);
					}
				});
				this.registerEvent(evt);
			}
		});
	}

	registerMenu() {
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFolder)) return;
				menu.addItem((item) => {
					item.setSection("action-primary")
						.setIcon("list")
						.setTitle("New outliner file")
						.onClick(async () => {
							const newFile = await this.app.vault.create(
								`${file.path}/outliner-${moment().format(
									"YYYYMMDDHHmmss"
								)}.md`,
								`---\noutliner: true\n---\n\n- `
							);
							this.app.workspace.getLeaf(true).setViewState({
								type: OUTLINER_EDITOR_VIEW_ID,
								state: {
									file: newFile.path,
								},
								active: true,
							});
						});
				});
			})
		);

		this.registerEvent(
			this.app.workspace.on(
				"editor-menu",
				(
					menu: Menu,
					editor: Editor,
					info: MarkdownView | MarkdownFileInfo
				) => {
					if (!editor.somethingSelected()) return;
					if (!info?.file) return;

					menu.addItem((item) => {
						item.setSection("selection-link")
							.setIcon("list")
							.setTitle("Copy link to embed text fragment")
							.onClick(() => {
								copyLink(editor, info as MarkdownView, "embed");
							});
					}).addItem((item) => {
						item.setSection("selection-link")
							.setIcon("list")
							.setTitle("Copy link to text fragment")
							.onClick(() => {
								copyLink(editor, info as MarkdownView, "link");
							});
					});
				}
			)
		);
	}

	registerCommands() {
		this.addCommand({
			id: "duplicate-current-bullet-and-its-children",
			name: "Duplicate current bullet and its children",
			checkCallback: (checking: boolean) => {
				// Conditions to check
				// @ts-ignore
				const outlinerView = this.app.workspace.getActiveViewOfType(
					OutlinerEditorView as unknown as Constructor<View>
				);
				if (outlinerView) {
					// If checking is true, we're simply "checking" if the command can be run.
					// If checking is false, then we want to actually perform the operation.
					if (!checking) {
						const editor = (outlinerView as OutlinerEditorView)
							.editor;
						const cursor = editor?.getCursor();
						if (cursor === undefined) return;
						const pos = editor?.posToOffset(cursor);
						if (pos === undefined) return;
						const line = editor?.cm.state.doc.lineAt(pos);
						if (!line || !editor?.cm.state) return;
						const ranges =
							this.calculateRangeForZooming.calculateRangeForZooming(
								editor?.cm.state,
								line?.from
							);
						if (ranges) {
							const newPos =
								ranges.from +
								editor?.cm.state.doc.slice(
									ranges.from,
									ranges.to
								).length;
							editor?.cm.dispatch({
								changes: [
									{
										from: ranges.to,
										to: ranges.to,
										insert:
											"\n" +
											editor?.cm.state.doc.slice(
												ranges.from,
												ranges.to
											),
									},
								],
								selection: {
									head: editor?.cm.state.doc.lineAt(newPos)
										.to,
									anchor: editor?.cm.state.doc.lineAt(newPos)
										.to,
								},
							});
						} else {
							const newPos =
								line.from +
								editor?.cm.state.doc.slice(line.from, line.to)
									.length;
							editor?.cm.dispatch({
								changes: [
									{
										from: line.to,
										to: line.to,
										insert:
											"\n" +
											editor?.cm.state.doc.slice(
												line.from,
												line.to
											),
									},
								],
								selection: {
									head: editor?.cm.state.doc.lineAt(newPos)
										.to,
									anchor: editor?.cm.state.doc.lineAt(newPos)
										.to,
								},
							});
						}
					}

					// This command will only show up in Command Palette when the check function returns true
					return true;
				}
			},
		});

		this.addCommand({
			id: "search-in-current-file",
			name: "Search in current file",
			checkCallback: (checking: boolean) => {
				// Conditions to check
				// @ts-ignore
				const outlinerView = this.app.workspace.getActiveViewOfType(
					OutlinerEditorView as unknown as Constructor<View>
				);
				if (outlinerView) {
					// If checking is true, we're simply "checking" if the command can be run.
					// If checking is false, then we want to actually perform the operation.
					if (!checking) {
						(outlinerView as OutlinerEditorView).search();
					}

					// This command will only show up in Command Palette when the check function returns true
					return true;
				}
			},
		});

		this.addCommand({
			id: "open-as-outliner-view",
			name: "Open as Outliner View",
			checkCallback: (checking: boolean) => {
				// Conditions to check
				// @ts-ignore
				const markdownView = this.app.workspace.getActiveViewOfType(
					MarkdownView as unknown as Constructor<View>
				);
				if (
					markdownView &&
					markdownView.getViewType() === "markdown" &&
					this.app.metadataCache.getFileCache(markdownView.file)
						?.frontmatter?.[FRONT_MATTER_KEY]
				) {
					if (!checking) {
						this.outlinerFileModes[markdownView.leaf.id] =
							OUTLINER_EDITOR_VIEW_ID;
						this.setOutlinerView(markdownView.leaf, {
							file: markdownView.file?.path,
						});
					}

					// This command will only show up in Command Palette when the check function returns true
					return true;
				}
			},
		});

		this.addCommand({
			id: "open-as-markdown-view",
			name: "Open as Markdown View",
			checkCallback: (checking: boolean) => {
				// Conditions to check
				const outlinerView = this.app.workspace.getActiveViewOfType(
					OutlinerEditorView as unknown as Constructor<View>
				);
				if (outlinerView) {
					if (!checking) {
						this.outlinerFileModes[outlinerView.leaf.id] =
							"markdown";
						this.setMarkdownView(outlinerView.leaf);
					}

					// This command will only show up in Command Palette when the check function returns true
					return true;
				}
			},
		});

		this.addCommand({
			id: "copy-link-to-embed-text-fragment",
			name: "Copy link to embed text fragment",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				copyLink(editor, view, "embed");
			},
		});

		this.addCommand({
			id: "copy-link-to-text-fragment",
			name: "Copy link to text fragment",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				copyLink(editor, view, "link");
			},
		});
	}

	public async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
