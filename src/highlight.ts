import { Set } from "@nettleweb/core/intrinsics";

const CTRL_KW = new Set([
	"if", "else", "for", "while", "do", "switch", "case", "default",
	"break", "continue", "return", "throw", "try", "catch", "finally",
	"await", "yield", "import", "export", "from", "as", "with"
]);

const DECL_KW = new Set([
	"const", "let", "var", "function", "class", "extends", "static", "async",
	"new", "delete", "typeof", "void", "in", "instanceof", "this", "super",
	"true", "false", "null", "undefined", "debugger", "get", "set", "of"
]);

const REGEX_PRECEDING_KW = new Set([
	"return", "throw", "case", "delete", "void", "typeof", "in", "instanceof",
	"new", "await", "yield", "else", "do", "of"
]);

const BUILTIN_TYPES = new Set([
	"Object", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Function",
	"Promise", "Map", "Set", "WeakMap", "WeakSet", "Date", "RegExp", "Error",
	"TypeError", "SyntaxError", "ReferenceError", "RangeError", "URIError", "EvalError",
	"Math", "JSON", "Reflect", "Proxy", "Intl", "ArrayBuffer", "SharedArrayBuffer",
	"DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array",
	"Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
	"BigInt64Array", "BigUint64Array", "URL", "URLSearchParams", "Headers",
	"Request", "Response", "AbortController", "TextEncoder", "TextDecoder",
	"console", "window", "document", "globalThis", "self", "navigator", "location",
	"history", "performance", "localStorage", "sessionStorage", "NaN", "Infinity"
]);

export function escapeHtml(str: string): string {
	return str.replace(/[&<>]/g, (ch) => {
		switch (ch) {
			case "&": return "&amp;";
			case "<": return "&lt;";
			default: return "&gt;";
		}
	});
}

function isIdentStart(ch: number): boolean {
	return (
		(ch >= 65 && ch <= 90) ||
		(ch >= 97 && ch <= 122) ||
		ch === 95 || // _
		ch === 36 || // $
		ch >= 128
	);
}

function isIdentPart(ch: number): boolean {
	return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isDigit(ch: number): boolean {
	return ch >= 48 && ch <= 57;
}

function isHexDigit(ch: number): boolean {
	return isDigit(ch) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function isSpace(ch: number): boolean {
	return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 160;
}

function nextNonSpaceChar(src: string, idx: number): number {
	const len = src.length;
	while (idx < len && isSpace(src.charCodeAt(idx)))
		idx++;
	return idx < len ? src.charCodeAt(idx) : -1;
}

function span(cls: string, text: string): string {
	return "<span class=\"" + cls + "\">" + escapeHtml(text) + "</span>";
}

function highlightSlashCommand(src: string): string {
	let i = 0;
	const len = src.length;
	while (i < len && isSpace(src.charCodeAt(i)))
		i++;
	const parts: string[] = [];
	if (i > 0)
		parts.push(escapeHtml(src.slice(0, i)));

	let j = i + 1;
	while (j < len && !isSpace(src.charCodeAt(j)))
		j++;
	parts.push(span("hl-ctrl", src.slice(i, j)));
	if (j < len)
		parts.push(span("hl-str", src.slice(j)));
	return parts.join("");
}

/**
 * Highlights JavaScript source code into VS Code-themed HTML spans.
 * Tolerates incomplete or malformed syntax while typing.
 */
export function highlightJs(src: string): string {
	const len = src.length;
	if (len === 0)
		return "";

	// Check if input is a console slash command (starts with `/` after optional whitespace)
	{
		let k = 0;
		while (k < len && isSpace(src.charCodeAt(k)))
			k++;
		if (k < len && src.charCodeAt(k) === 47 && src.charCodeAt(k + 1) !== 47 && src.charCodeAt(k + 1) !== 42) {
			// Treat as slash command when there is no second `/` closing a regex on the first line
			const nl = src.indexOf("\n", k);
			const endLine = nl === -1 ? len : nl;
			const secondSlash = src.indexOf("/", k + 1);
			if (secondSlash === -1 || secondSlash >= endLine)
				return highlightSlashCommand(src);
		}
	}

	const out: string[] = [];
	const braceStack: ("brace" | "tmpl")[] = [];
	let i = 0;
	let allowRegexp = true;
	let afterDot = false;
	let prevWord = "";

	function scanTemplateChunk(includeBacktick: boolean): void {
		const start = includeBacktick ? i++ : i;
		while (i < len) {
			const c = src.charCodeAt(i);
			if (c === 92) { // backslash
				i += i + 1 < len ? 2 : 1;
			} else if (c === 96) { // closing `
				i++;
				out.push(span("hl-str", src.slice(start, i)));
				allowRegexp = false;
				afterDot = false;
				prevWord = "";
				return;
			} else if (c === 36 && src.charCodeAt(i + 1) === 123) { // ${
				if (i > start)
					out.push(span("hl-str", src.slice(start, i)));
				out.push(span("hl-kw", "${"));
				i += 2;
				braceStack.push("tmpl");
				allowRegexp = true;
				afterDot = false;
				prevWord = "";
				return;
			} else {
				i++;
			}
		}
		if (i > start)
			out.push(span("hl-str", src.slice(start, i)));
	}

	while (i < len) {
		const ch = src.charCodeAt(i);

		// Whitespace
		if (isSpace(ch)) {
			const start = i;
			while (i < len && isSpace(src.charCodeAt(i)))
				i++;
			out.push(src.slice(start, i));
			continue;
		}

		// Comments or RegExp or `/`
		if (ch === 47) { // /
			const next = src.charCodeAt(i + 1);
			if (next === 47) { // //
				const start = i;
				i += 2;
				while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13)
					i++;
				out.push(span("hl-cmt", src.slice(start, i)));
				continue;
			}
			if (next === 42) { // /*
				const start = i;
				i += 2;
				while (i < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47))
					i++;
				if (i < len)
					i += 2;
				out.push(span("hl-cmt", src.slice(start, i)));
				continue;
			}
			if (allowRegexp) {
				const start = i;
				i++;
				let inClass = false;
				let closed = false;
				while (i < len) {
					const rc = src.charCodeAt(i);
					if (rc === 10 || rc === 13)
						break;
					if (rc === 92) { // backslash
						i += i + 1 < len && src.charCodeAt(i + 1) !== 10 && src.charCodeAt(i + 1) !== 13 ? 2 : 1;
						continue;
					}
					if (rc === 91) // [
						inClass = true;
					else if (rc === 93) // ]
						inClass = false;
					else if (rc === 47 && !inClass) {
						i++;
						closed = true;
						break;
					}
					i++;
				}
				if (closed) {
					while (i < len && isIdentStart(src.charCodeAt(i)))
						i++;
				}
				out.push(span("hl-reg", src.slice(start, i)));
				allowRegexp = false;
				afterDot = false;
				prevWord = "";
				continue;
			}
		}

		// String literals (' or ")
		if (ch === 34 || ch === 39) {
			const quote = ch;
			const start = i++;
			while (i < len) {
				const sc = src.charCodeAt(i);
				if (sc === 92) {
					i += i + 1 < len ? 2 : 1;
				} else if (sc === quote) {
					i++;
					break;
				} else if (sc === 10 || sc === 13) {
					break;
				} else {
					i++;
				}
			}
			out.push(span("hl-str", src.slice(start, i)));
			allowRegexp = false;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Template literal start (`)
		if (ch === 96) {
			scanTemplateChunk(true);
			continue;
		}

		// Numbers (including .5)
		if (isDigit(ch) || (ch === 46 && isDigit(src.charCodeAt(i + 1)))) {
			const start = i;
			if (ch === 48 && (src.charCodeAt(i + 1) === 120 || src.charCodeAt(i + 1) === 88)) { // 0x
				i += 2;
				while (i < len && (isHexDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95))
					i++;
			} else if (ch === 48 && (src.charCodeAt(i + 1) === 98 || src.charCodeAt(i + 1) === 66)) { // 0b
				i += 2;
				while (i < len && (src.charCodeAt(i) === 48 || src.charCodeAt(i) === 49 || src.charCodeAt(i) === 95))
					i++;
			} else if (ch === 48 && (src.charCodeAt(i + 1) === 111 || src.charCodeAt(i + 1) === 79)) { // 0o
				i += 2;
				while (i < len && ((src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 55) || src.charCodeAt(i) === 95))
					i++;
			} else {
				while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95))
					i++;
				if (src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) !== 46) {
					i++;
					while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95))
						i++;
				}
				const exp = src.charCodeAt(i);
				if (exp === 101 || exp === 69) { // e / E
					i++;
					if (src.charCodeAt(i) === 43 || src.charCodeAt(i) === 45)
						i++;
					while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95))
						i++;
				}
			}
			if (src.charCodeAt(i) === 110) // BigInt n
				i++;
			out.push(span("hl-num", src.slice(start, i)));
			allowRegexp = false;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Private identifier (#name)
		if (ch === 35 && isIdentStart(src.charCodeAt(i + 1))) {
			const start = i++;
			while (i < len && isIdentPart(src.charCodeAt(i)))
				i++;
			const nextCh = nextNonSpaceChar(src, i);
			out.push(span(nextCh === 40 ? "hl-fn" : "hl-prop", src.slice(start, i)));
			allowRegexp = false;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Identifiers & keywords
		if (isIdentStart(ch)) {
			const start = i++;
			while (i < len && isIdentPart(src.charCodeAt(i)))
				i++;
			const word = src.slice(start, i);
			const nextCh = nextNonSpaceChar(src, i);

			let cls: string;
			if (!afterDot && CTRL_KW.has(word)) {
				cls = "hl-ctrl";
				allowRegexp = REGEX_PRECEDING_KW.has(word);
			} else if (!afterDot && DECL_KW.has(word)) {
				cls = "hl-kw";
				allowRegexp = REGEX_PRECEDING_KW.has(word);
			} else if (nextCh === 40 && prevWord !== "new") { // followed by (
				cls = BUILTIN_TYPES.has(word) && (word.charCodeAt(0) >= 65 && word.charCodeAt(0) <= 90) ? "hl-type" : "hl-fn";
				allowRegexp = false;
			} else if (afterDot) {
				cls = "hl-prop";
				allowRegexp = false;
			} else if (
				prevWord === "class" ||
				prevWord === "extends" ||
				prevWord === "new" ||
				BUILTIN_TYPES.has(word) ||
				(word.length > 1 && word.charCodeAt(0) >= 65 && word.charCodeAt(0) <= 90 && /[a-z]/.test(word))
			) {
				cls = "hl-type";
				allowRegexp = false;
			} else if (nextCh === 58 && allowRegexp) { // object key `foo:`
				cls = "hl-prop";
				allowRegexp = false;
			} else {
				cls = "hl-var";
				allowRegexp = false;
			}

			out.push(span(cls, word));
			afterDot = false;
			prevWord = word;
			continue;
		}

		// Braces & template interpolation tracking
		if (ch === 123) { // {
			braceStack.push("brace");
			out.push("{");
			i++;
			allowRegexp = true;
			afterDot = false;
			prevWord = "";
			continue;
		}
		if (ch === 125) { // }
			const kind = braceStack.pop();
			if (kind === "tmpl") {
				out.push(span("hl-kw", "}"));
				i++;
				scanTemplateChunk(false);
				continue;
			}
			out.push("}");
			i++;
			allowRegexp = true;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Dot / optional chaining / spread
		if (ch === 46) { // .
			if (src.charCodeAt(i + 1) === 46 && src.charCodeAt(i + 2) === 46) {
				out.push("...");
				i += 3;
				allowRegexp = true;
				afterDot = false;
			} else {
				out.push(".");
				i++;
				allowRegexp = false;
				afterDot = true;
			}
			prevWord = "";
			continue;
		}

		if (ch === 63 && src.charCodeAt(i + 1) === 46 && !isDigit(src.charCodeAt(i + 2))) { // ?.
			out.push("?.");
			i += 2;
			allowRegexp = false;
			afterDot = true;
			prevWord = "";
			continue;
		}

		// Arrow =>
		if (ch === 61 && src.charCodeAt(i + 1) === 62) {
			out.push(span("hl-kw", "=&gt;"));
			i += 2;
			allowRegexp = true;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Closing delimiters that disallow regex right after
		if (ch === 41 || ch === 93) { // ) or ]
			out.push(src[i]);
			i++;
			allowRegexp = false;
			afterDot = false;
			prevWord = "";
			continue;
		}

		// ++ / --
		if ((ch === 43 && src.charCodeAt(i + 1) === 43) || (ch === 45 && src.charCodeAt(i + 1) === 45)) {
			out.push(src.slice(i, i + 2));
			i += 2;
			// leave allowRegexp false if postfix, true if prefix - conservatively false after var
			afterDot = false;
			prevWord = "";
			continue;
		}

		// Multi-char or single-char operators/punctuation
		out.push(escapeHtml(src[i]));
		i++;
		allowRegexp = true;
		afterDot = false;
		prevWord = "";
	}

	return out.join("");
}
