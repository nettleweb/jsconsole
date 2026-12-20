import rewrite, { _module, _scope } from "./rewrite";
import { escapeHtml, highlightJs } from "./highlight";
import {
	apply,
	Array,
	DataView,
	Date,
	defineProperty,
	Error,
	Function,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	isArray,
	isArrayBuffer,
	isArrayBufferView,
	Map,
	ownKeys,
	Set,
	String,
	symToString
} from "@nettleweb/core/intrinsics";

(async ({ window: win, document: doc }: {
	readonly window: Window;
	readonly document: Document;
}) => {
	function $<T extends HTMLElement = HTMLElement>(id: string): T {
		const elem = doc.getElementById(id);
		if (elem == null)
			throw new Error("Element does not exist: " + id);
		return elem as T;
	}

	if (doc.readyState !== "complete") {
		await new Promise<void>((resolve) => {
			const callback = () => {
				if (doc.readyState === "complete") {
					doc.removeEventListener("readystatechange", callback);
					resolve();
				}
			};
			doc.addEventListener("readystatechange", callback, { passive: true });
		});
	}

	const errElem = $("error");
	const consoleEl = $("console");
	const output = $("output");
	const input = $<HTMLTextAreaElement>("input");
	const inputHighlight = $("input-highlight");
	const btnClear = $<HTMLButtonElement>("btn-clear");
	const btnHelp = $<HTMLButtonElement>("btn-help");
	const btnTheme = $<HTMLButtonElement>("btn-theme");

	win.onerror = (_, file, line, col, err) => {
		const msg = "Unhandled error at " + (file || "unknown source") + " " + (line || "X") + ":" + (col || "X") + "\n\nMessage: " + String(err);
		errElem.textContent = msg;
		errElem.style.display = "block";
	};

	const THEME_KEY = "jsconsole-theme";
	function applyTheme(light: boolean): void {
		if (light) {
			doc.body.classList.add("theme-light");
			btnTheme.textContent = "Dark";
		} else {
			doc.body.classList.remove("theme-light");
			btnTheme.textContent = "Light";
		}
		try {
			win.localStorage.setItem(THEME_KEY, light ? "light" : "dark");
		} catch {
			// ignore storage errors in restricted contexts
		}
	}

	try {
		const saved = win.localStorage.getItem(THEME_KEY);
		if (saved === "light")
			applyTheme(true);
	} catch {
		// ignore
	}

	btnTheme.onclick = () => {
		applyTheme(!doc.body.classList.contains("theme-light"));
		input.focus({ preventScroll: true });
	};

	btnClear.onclick = () => {
		output.innerHTML = "";
		input.focus({ preventScroll: true });
	};

	btnHelp.onclick = () => {
		runCmd("/help").then(() => {
			input.focus({ preventScroll: true });
		});
	};

	const history: string[] = [];
	let current = 0;
	let running = false;

	function syncHighlight(): void {
		const val = input.value;
		if (val.length === 0) {
			inputHighlight.innerHTML = "";
		} else {
			const trailingNewline = val.charCodeAt(val.length - 1) === 10;
			inputHighlight.innerHTML = highlightJs(val) + (trailingNewline ? "\u200b" : "");
		}
	}

	function scrollBottom(): void {
		consoleEl.scrollTop = consoleEl.scrollHeight;
	}

	function setInputValue(val: string): void {
		input.value = val;
		syncHighlight();
		const pos = val.length;
		input.setSelectionRange(pos, pos);
		scrollBottom();
	}

	function isOnFirstLine(): boolean {
		const pos = input.selectionStart ?? 0;
		return input.value.lastIndexOf("\n", pos - 1) === -1;
	}

	function isOnLastLine(): boolean {
		const pos = input.selectionEnd ?? input.value.length;
		return input.value.indexOf("\n", pos) === -1;
	}

	input.addEventListener("input", () => {
		syncHighlight();
		scrollBottom();
	});

	input.addEventListener("keydown", (e) => {
		if (running) {
			e.preventDefault();
			return;
		}

		switch (e.key) {
			case "ArrowUp":
				if (isOnFirstLine() && current > 0) {
					e.preventDefault();
					e.stopPropagation();
					setInputValue(history[--current]);
				}
				break;
			case "ArrowDown":
				if (isOnLastLine() && current < history.length) {
					e.preventDefault();
					e.stopPropagation();
					setInputValue(history[++current] || "");
				}
				break;
			case "Tab": {
				e.preventDefault();
				const start = input.selectionStart ?? 0;
				const end = input.selectionEnd ?? start;
				const val = input.value;
				input.value = val.slice(0, start) + "\t" + val.slice(end);
				input.setSelectionRange(start + 1, start + 1);
				syncHighlight();
				break;
			}
			case "Enter": {
				if (e.shiftKey)
					break;
				const cmd = input.value.trim();
				if (cmd.length > 0) {
					e.preventDefault();
					e.stopPropagation();

					if (history.length === 0 || history[history.length - 1] !== cmd)
						history.push(cmd);
					current = history.length;

					running = true;
					input.readOnly = true;
					input.value = "";
					syncHighlight();

					runCmd(cmd).finally(() => {
						running = false;
						input.readOnly = false;
						input.focus({ preventScroll: true });
						scrollBottom();
					});
				} else {
					e.preventDefault();
				}
				break;
			}
			default:
				break;
		}
	});

	consoleEl.addEventListener("click", (e) => {
		const target = e.target as HTMLElement | null;
		if (target != null && (target.tagName === "BUTTON" || target.closest("button") != null))
			return;
		const sel = win.getSelection();
		if (sel != null && sel.toString().length > 0)
			return;
		input.focus({ preventScroll: true });
	});

	const scope = { __proto__: null } as Record<string, any>;
	const module = { __proto__: null } as Record<string, any>;

	defineProperty(module, "global", {
		value: (...args: string[]) => {
			for (const k of args) {
				delete scope[k];
				if (!(k in win))
					(win as any)[k] = void 0;
			}
		},
		writable: false,
		enumerable: false,
		configurable: false
	});
	defineProperty(module, "scope", {
		value: (...args: string[]) => {
			for (const k of args) {
				if (!(k in scope))
					scope[k] = void 0;
			}
		},
		writable: false,
		enumerable: false,
		configurable: false
	});
	defineProperty(module, "meta", {
		value: { url: win.location.href },
		writable: false,
		enumerable: false,
		configurable: false
	});

	// Delegated action table for output buttons (copy, expand/collapse, show more)
	const buttonActions = new WeakMap<HTMLElement, (btn: HTMLButtonElement) => void>();
	output.addEventListener("click", (e) => {
		const target = e.target as HTMLElement | null;
		if (target == null)
			return;
		const btn = target.closest("button") as HTMLButtonElement | null;
		if (btn == null)
			return;
		const action = buttonActions.get(btn);
		if (action != null)
			action(btn);
	});

	function createActionButton(cls: string, title: string, onClick: (btn: HTMLButtonElement) => void): HTMLButtonElement {
		const btn = doc.createElement("button");
		btn.type = "button";
		btn.title = title;
		btn.className = cls;
		buttonActions.set(btn, onClick);
		return btn;
	}

	function createCopyButton(getText: () => string): HTMLButtonElement {
		return createActionButton("icon-btn btn-copy", "Copy text", (btn) => {
			try {
				win.navigator.clipboard?.writeText(getText());
				btn.classList.add("copied");
				setTimeout(() => btn.classList.remove("copied"), 700);
			} catch {
				// ignore clipboard failures
			}
		});
	}

	function escapeString(str: string): string {
		return str.replace(/["'\\\x00-\x1f\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, (ch) => {
			switch (ch) {
				case "\"": return "\\\"";
				case "\'": return "\\\'";
				case "\\": return "\\\\";
				case "\b": return "\\b";
				case "\f": return "\\f";
				case "\n": return "\\n";
				case "\r": return "\\r";
				case "\t": return "\\t";
				default:
					return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
			}
		});
	}

	function getClassName(obj: any): string | null {
		try {
			const name = obj[symToString];
			if (typeof name === "string")
				return name;

			const struct = obj.constructor;
			if (typeof struct === "function") {
				const fnName = struct.name;
				if (typeof fnName === "string" && fnName.length > 0)
					return fnName;
			}
		} catch {
			// ignore
		}
		return null;
	}

	function appendText(parent: Node, text: string): Text {
		const node = doc.createTextNode(text);
		parent.appendChild(node);
		return node;
	}

	function appendSpan(parent: Node, text: string, cls?: string): HTMLSpanElement {
		const elem = doc.createElement("span");
		if (cls != null)
			elem.className = cls;
		elem.textContent = text;
		parent.appendChild(elem);
		return elem;
	}

	const PAGE_SIZE = 100;
	const STRING_PREVIEW_LIMIT = 64;

	function printString(value: string, parent: Node): void {
		const escaped = "\"" + escapeString(value) + "\"";
		const wrap = doc.createElement("span");
		wrap.className = "val-wrap";

		if (escaped.length > STRING_PREVIEW_LIMIT) {
			const text = doc.createElement("span");
			text.className = "hl-str";
			const collapsedHtml = "\"<span class=\"hl-muted\">... (" + value.length + " chars)</span>\"";
			text.innerHTML = collapsedHtml;
			wrap.appendChild(text);

			wrap.appendChild(createCopyButton(() => value));
			let expanded = false;
			wrap.appendChild(createActionButton("icon-btn btn-expand", "Expand", (btn) => {
				expanded = !expanded;
				if (expanded) {
					btn.title = "Collapse";
					btn.className = "icon-btn btn-collapse";
					text.textContent = escaped;
				} else {
					btn.title = "Expand";
					btn.className = "icon-btn btn-expand";
					text.innerHTML = collapsedHtml;
				}
			}));
		} else {
			appendSpan(wrap, escaped, "hl-str");
			wrap.appendChild(createCopyButton(() => value));
		}

		parent.appendChild(wrap);
	}

	function printFunction(value: any, parent: Node): void {
		const wrap = doc.createElement("span");
		wrap.className = "val-wrap";

		let fnText = "";
		const fnName = typeof value.name === "string" && value.name.length > 0 ? value.name : "";
		const collapsedHtml = "<span class=\"hl-kw\">function</span> " +
			(fnName.length > 0 ? "<span class=\"hl-fn\">" + escapeHtml(fnName) + "</span>" : "") +
			"(<span class=\"hl-muted\">...</span>) { <span class=\"hl-muted\">...</span> }";

		const text = doc.createElement("span");
		text.innerHTML = collapsedHtml;
		wrap.appendChild(text);

		const getFnText = () => {
			if (fnText.length === 0)
				fnText = String(value).trim();

			return fnText;
		};

		wrap.appendChild(createCopyButton(getFnText));
		let expanded = false;
		wrap.appendChild(createActionButton("icon-btn btn-expand", "Expand", (btn) => {
			expanded = !expanded;
			if (expanded) {
				btn.title = "Collapse";
				btn.className = "icon-btn btn-collapse";
				text.innerHTML = highlightJs(getFnText());
			} else {
				btn.title = "Expand";
				btn.className = "icon-btn btn-expand";
				text.innerHTML = collapsedHtml;
			}
		}));

		parent.appendChild(wrap);
	}

	function printObject(value: any, parent: Node): void {
		const wrap = doc.createElement("span");
		wrap.className = "val-tree";

		const name = getClassName(value) || "";
		const dummy = name.length > 0 ? name + " { ... }" : "{ ... }";
		const text = appendSpan(wrap, dummy);

		let expanded = false;
		wrap.appendChild(createActionButton("icon-btn btn-expand", "Expand", (btn) => {
			expanded = !expanded;
			if (!expanded) {
				btn.title = "Expand";
				btn.className = "icon-btn btn-expand";
				text.textContent = dummy;
				return;
			}

			btn.title = "Collapse";
			btn.className = "icon-btn btn-collapse";
			text.textContent = "";

			const frag = doc.createDocumentFragment();
			appendText(frag, name.length > 0 ? name + " {\n" : "{\n");

			let proto: any = null;
			try {
				proto = getPrototypeOf(value);
			} catch {
				proto = null;
			}
			if (proto != null) {
				appendText(frag, "\t");
				appendSpan(frag, "#prototype", "hl-muted");
				appendText(frag, ": ");
				printObject(proto, frag);
				appendText(frag, ",\n");
			}

			let keys: (string | symbol)[] = [];
			try {
				keys = ownKeys(value);
			} catch (err) {
				appendText(frag, "\t");
				appendSpan(frag, "<inaccessible: " + String(err) + ">", "hl-err");
				appendText(frag, "\n}");
				text.appendChild(frag);
				return;
			}

			const bodyContainer = doc.createDocumentFragment();
			let offset = 0;

			const renderChunk = (target: Node): void => {
				const end = offset + PAGE_SIZE < keys.length ? offset + PAGE_SIZE : keys.length;
				const chunkFrag = doc.createDocumentFragment();

				for (let i = offset; i < end; i++) {
					const key = keys[i];
					appendText(chunkFrag, "\t");

					let desc: PropertyDescriptor | undefined;
					try {
						desc = getOwnPropertyDescriptor(value, key);
					} catch (err) {
						appendSpan(chunkFrag, typeof key === "string" ? key : "[" + key.toString() + "]", "hl-prop");
						appendText(chunkFrag, ": ");
						appendSpan(chunkFrag, "<error: " + String(err) + ">", "hl-err");
						appendText(chunkFrag, ",\n");
						continue;
					}

					if (desc != null) {
						const keyLabel = typeof key === "string" ? key : "[" + key.toString() + "]";
						const keyCls = (desc.enumerable ?? true) ? "hl-prop" : "hl-muted";

						if ("value" in desc) {
							if (!(desc.writable ?? true))
								appendSpan(chunkFrag, "readonly ", "hl-kw");
							if (!(desc.configurable ?? true))
								appendSpan(chunkFrag, "final ", "hl-kw");

							appendSpan(chunkFrag, keyLabel, keyCls);
							appendText(chunkFrag, ": ");
							printValue(desc.value, chunkFrag);
							appendText(chunkFrag, ",\n");
						} else {
							if (!(desc.configurable ?? true))
								appendSpan(chunkFrag, "final ", "hl-kw");

							if ("get" in desc) {
								appendSpan(chunkFrag, "get ", "hl-kw");
								appendSpan(chunkFrag, keyLabel, keyCls);
								appendText(chunkFrag, "() { ... }, ");
							}
							if ("set" in desc) {
								appendSpan(chunkFrag, "set ", "hl-kw");
								appendSpan(chunkFrag, keyLabel, keyCls);
								appendText(chunkFrag, "(v) { ... }, ");
							}
							appendText(chunkFrag, "\n");
						}
					}
				}

				offset = end;

				if (offset < keys.length) {
					appendText(chunkFrag, "\t");
					const moreBtn = createActionButton("more-btn", "Show more properties", (mBtn) => {
						const nextFrag = doc.createDocumentFragment();
						renderChunk(nextFrag);
						mBtn.replaceWith(nextFrag);
					});
					moreBtn.textContent = "Show more (" + (keys.length - offset) + " remaining)";
					chunkFrag.appendChild(moreBtn);
					appendText(chunkFrag, "\n");
				}

				target.appendChild(chunkFrag);
			};

			renderChunk(bodyContainer);
			frag.appendChild(bodyContainer);
			appendText(frag, "}");
			text.appendChild(frag);
		}));

		parent.appendChild(wrap);
	}

	function printIndexed(value: ArrayLike<any>, label: string, parent: Node): void {
		const len = value.length;
		if (len === 0) {
			appendSpan(parent, label.length > 0 ? label + "(0) []" : "[]", label.length > 0 ? "hl-type" : void 0);
			return;
		}

		const wrap = doc.createElement("span");
		wrap.className = "val-tree";
		const dummy = (label.length > 0 ? label + "(" + len + ") " : "(" + len + ") ") + "[ ... ]";
		const text = appendSpan(wrap, dummy);

		let expanded = false;
		wrap.appendChild(createActionButton("icon-btn btn-expand", "Expand", (btn) => {
			expanded = !expanded;
			if (!expanded) {
				btn.title = "Expand";
				btn.className = "icon-btn btn-expand";
				text.textContent = dummy;
				return;
			}

			btn.title = "Collapse";
			btn.className = "icon-btn btn-collapse";
			text.textContent = "";

			const frag = doc.createDocumentFragment();
			appendText(frag, (label.length > 0 ? label + "(" + len + ") " : "") + "[\n");

			let offset = 0;
			const renderChunk = (target: Node): void => {
				const end = offset + PAGE_SIZE < len ? offset + PAGE_SIZE : len;
				const chunkFrag = doc.createDocumentFragment();

				for (let i = offset; i < end; i++) {
					appendText(chunkFrag, "\t");
					appendSpan(chunkFrag, String(i), "hl-muted");
					appendText(chunkFrag, ": ");
					if (i in value)
						printValue(value[i], chunkFrag);
					else
						appendSpan(chunkFrag, "<empty>", "hl-muted");
					appendText(chunkFrag, ",\n");
				}

				offset = end;

				if (offset < len) {
					appendText(chunkFrag, "\t");
					const moreBtn = createActionButton("more-btn", "Show more elements", (mBtn) => {
						const nextFrag = doc.createDocumentFragment();
						renderChunk(nextFrag);
						mBtn.replaceWith(nextFrag);
					});
					moreBtn.textContent = "Show more (" + (len - offset) + " remaining)";
					chunkFrag.appendChild(moreBtn);
					appendText(chunkFrag, "\n");
				}

				target.appendChild(chunkFrag);
			};

			renderChunk(frag);
			appendText(frag, "]");
			text.appendChild(frag);
		}));

		parent.appendChild(wrap);
	}

	function printMapOrSet(value: Map<any, any> | Set<any>, isMap: boolean, parent: Node): void {
		const size = value.size;
		const label = isMap ? "Map" : "Set";
		if (size === 0) {
			appendSpan(parent, label + "(0) {}", "hl-type");
			return;
		}

		const wrap = doc.createElement("span");
		wrap.className = "val-tree";
		const dummy = label + "(" + size + ") { ... }";
		const text = appendSpan(wrap, dummy);

		let expanded = false;
		wrap.appendChild(createActionButton("icon-btn btn-expand", "Expand", (btn) => {
			expanded = !expanded;
			if (!expanded) {
				btn.title = "Expand";
				btn.className = "icon-btn btn-expand";
				text.textContent = dummy;
				return;
			}

			btn.title = "Collapse";
			btn.className = "icon-btn btn-collapse";
			text.textContent = "";

			const frag = doc.createDocumentFragment();
			appendText(frag, label + "(" + size + ") {\n");

			const entries = isMap
				? Array.from((value as Map<any, any>).entries())
				: Array.from((value as Set<any>).values());

			let offset = 0;
			const renderChunk = (target: Node): void => {
				const end = offset + PAGE_SIZE < entries.length ? offset + PAGE_SIZE : entries.length;
				const chunkFrag = doc.createDocumentFragment();

				for (let i = offset; i < end; i++) {
					appendText(chunkFrag, "\t");
					if (isMap) {
						const pair = entries[i] as [any, any];
						printValue(pair[0], chunkFrag);
						appendText(chunkFrag, " => ");
						printValue(pair[1], chunkFrag);
					} else {
						printValue(entries[i], chunkFrag);
					}
					appendText(chunkFrag, ",\n");
				}

				offset = end;

				if (offset < entries.length) {
					appendText(chunkFrag, "\t");
					const moreBtn = createActionButton("more-btn", "Show more entries", (mBtn) => {
						const nextFrag = doc.createDocumentFragment();
						renderChunk(nextFrag);
						mBtn.replaceWith(nextFrag);
					});
					moreBtn.textContent = "Show more (" + (entries.length - offset) + " remaining)";
					chunkFrag.appendChild(moreBtn);
					appendText(chunkFrag, "\n");
				}

				target.appendChild(chunkFrag);
			};

			renderChunk(frag);
			appendText(frag, "}");
			text.appendChild(frag);
		}));

		parent.appendChild(wrap);
	}

	function printValue(value: any, parent: Node): void {
		switch (typeof value) {
			case "number":
				appendSpan(parent, value.toString(10), "hl-num");
				break;
			case "bigint":
				appendSpan(parent, String(value) + "n", "hl-num");
				break;
			case "symbol":
				appendSpan(parent, value.toString(), "hl-sym");
				break;
			case "boolean":
				appendSpan(parent, value ? "true" : "false", "hl-kw");
				break;
			case "undefined":
				appendSpan(parent, "undefined", "hl-muted");
				break;
			case "string":
				printString(value, parent);
				break;
			case "function":
				printFunction(value, parent);
				break;
			default:
				if (value == null) {
					appendSpan(parent, "null", "hl-muted");
				} else if (isArray(value)) {
					printIndexed(value, "", parent);
				} else if (value instanceof RegExp) {
					appendSpan(parent, value.toString(), "hl-reg");
				} else if (value instanceof Date) {
					const time = value.getTime();
					appendSpan(parent, time === time ? "Date(" + value.toISOString() + ")" : "Invalid Date", "hl-type");
				} else if (value instanceof Error) {
					appendSpan(parent, value.name + ": " + value.message, "hl-err");
					if (value.stack) {
						appendText(parent, " ");
						printObject(value, parent);
					}
				} else if (value instanceof Map) {
					printMapOrSet(value, true, parent);
				} else if (value instanceof Set) {
					printMapOrSet(value, false, parent);
				} else if (isArrayBuffer(value)) {
					appendSpan(parent, "ArrayBuffer(" + value.byteLength + ")", "hl-type");
				} else if (isArrayBufferView(value)) {
					const name = getClassName(value) || "ArrayBufferView";
					if (value instanceof DataView)
						appendSpan(parent, "DataView(" + value.byteLength + ")", "hl-type");
					else
						printIndexed(value as unknown as ArrayLike<any>, name, parent);
				} else {
					printObject(value, parent);
				}
		}
	}

	function appendEntryCmd(cmd: string): HTMLElement {
		const entry = doc.createElement("div");
		entry.className = "entry";

		const cmdRow = doc.createElement("div");
		cmdRow.className = "entry-cmd";

		const glyph = doc.createElement("span");
		glyph.className = "prompt-glyph";
		glyph.textContent = "\u203a";

		const code = doc.createElement("div");
		code.className = "entry-code";
		code.innerHTML = highlightJs(cmd);

		cmdRow.appendChild(glyph);
		cmdRow.appendChild(code);
		entry.appendChild(cmdRow);
		output.appendChild(entry);
		scrollBottom();
		return entry;
	}

	function appendEntryResult(entry: HTMLElement, isError: boolean, build: (resultEl: HTMLElement) => void): void {
		if (isError)
			entry.classList.add("entry-error");

		const outRow = doc.createElement("div");
		outRow.className = "entry-out";

		const glyph = doc.createElement("span");
		glyph.className = "out-glyph";
		glyph.textContent = isError ? "\u2715" : "\u2039";

		const result = doc.createElement("div");
		result.className = "entry-result";
		build(result);

		outRow.appendChild(glyph);
		outRow.appendChild(result);
		entry.appendChild(outRow);
		scrollBottom();
	}

	async function runCmd(rawCmd: string): Promise<void> {
		const cmd = rawCmd.trim();
		if (cmd.length === 0)
			return;

		if (cmd.charAt(0) === "/") {
			const args = cmd.slice(1).replace(/\s+/g, " ").split(" ");
			const sub = args[0];

			if (sub === "clear") {
				if (args.length > 1) {
					const entry = appendEntryCmd(cmd);
					appendEntryResult(entry, true, (res) => {
						appendSpan(res, "Error: Invalid argument.\nTry '/help' for more information.", "hl-err");
					});
				} else {
					output.innerHTML = "";
				}
				return;
			}

			const entry = appendEntryCmd(cmd);
			switch (sub) {
				case "help":
					appendEntryResult(entry, false, (res) => {
						const frag = doc.createDocumentFragment();
						appendSpan(frag, "JSConsole v0.2.0\n", "hl-info");
						appendSpan(frag, "Usage:\n", "hl-warn");
						appendText(frag, "  \u2022 Commands starting with '/' execute built-in console commands.\n");
						appendText(frag, "  \u2022 All other inputs run as strict async JavaScript.\n");
						appendText(frag, "  \u2022 Enter executes; Shift+Enter inserts a newline; Up/Down navigates history.\n\n");
						appendSpan(frag, "Built-in commands:\n", "hl-ok");
						appendText(frag, "  /clear    Clear the console output.\n");
						appendText(frag, "  /help     Display this help message.\n");
						appendText(frag, "  /version  Show version information.");
						res.appendChild(frag);
					});
					break;
				case "version":
					if (args.length > 1) {
						appendEntryResult(entry, true, (res) => {
							appendSpan(res, "Error: Invalid argument.\nTry '/help' for more information.", "hl-err");
						});
					} else {
						appendEntryResult(entry, false, (res) => {
							appendSpan(res, "v0.2.0", "hl-info");
						});
					}
					break;
				default:
					appendEntryResult(entry, true, (res) => {
						appendSpan(res, sub + ": command not found.\nTry '/help' for a list of built-in commands.", "hl-err");
					});
					break;
			}
			return;
		}

		const entry = appendEntryCmd(cmd);

		let compiled: string;
		try {
			compiled = rewrite(cmd, ownKeys(scope) as string[]);
		} catch (err) {
			appendEntryResult(entry, true, (res) => {
				appendSpan(res, String(err), "hl-err");
			});
			return;
		}

		if (compiled.length === 0) {
			appendEntryResult(entry, false, (res) => {
				printValue(void 0, res);
			});
			return;
		}

		let value: any;
		try {
			value = await apply(
				Function(
					"arguments",
					"self",
					"window",
					"globalThis",
					_scope,
					_module,
					"return(async()=>{\"use strict\";\n" + compiled + "\n})();"
				),
				win,
				[void 0, win, win, win, scope, module]
			);
		} catch (err) {
			appendEntryResult(entry, true, (res) => {
				appendSpan(res, "Uncaught " + String(err), "hl-err");
			});
			return;
		}

		appendEntryResult(entry, false, (res) => {
			const frag = doc.createDocumentFragment();
			printValue(value, frag);
			res.appendChild(frag);
		});
	}

	input.focus({ preventScroll: true });
})(window);
