import {
	AnyNode,
	ArrayPattern,
	AssignmentPattern,
	BlockStatement,
	Class,
	Expression,
	Function as AcornFunction,
	Identifier,
	MethodDefinition,
	ObjectPattern,
	Parser,
	Pattern,
	PrivateIdentifier,
	Program,
	Property,
	PropertyDefinition,
	RestElement,
	Statement,
	StaticBlock,
	SwitchCase,
	VariableDeclaration,
	VariableDeclarator
} from "acorn";

export const _module: string = "_$$$module_";
export const _scope: string = "_$$$scope_";

interface Edit {
	start: number;
	end: number;
	order: number;
	text: string;
}

const PARSE_OPTS = {
	ranges: false,
	locations: false,
	sourceType: "module" as const,
	ecmaVersion: "latest" as const,
	allowHashBang: true,
	allowReserved: false,
	checkPrivateFields: true,
	allowAwaitOutsideFunction: true,
	allowReturnOutsideFunction: true
};

function scopeRef(name: string): string {
	return name === "__proto__" ? _scope + "[\"__proto__\"]" : _scope + "." + name;
}

function collectPatternNames(out: Set<string>, pat: Pattern): void {
	switch (pat.type) {
		case "Identifier":
			out.add(pat.name);
			break;
		case "RestElement":
			collectPatternNames(out, pat.argument);
			break;
		case "ArrayPattern":
			for (const el of pat.elements) {
				if (el != null)
					collectPatternNames(out, el);
			}
			break;
		case "ObjectPattern":
			for (const prop of pat.properties) {
				if (prop.type === "Property")
					collectPatternNames(out, prop.value);
				else
					collectPatternNames(out, prop.argument);
			}
			break;
		case "AssignmentPattern":
			collectPatternNames(out, pat.left);
			break;
		default:
			break;
	}
}

function collectVarNamesInStatement(out: Set<string>, stmt: Statement): void {
	switch (stmt.type) {
		case "VariableDeclaration":
			if (stmt.kind === "var") {
				for (const d of stmt.declarations)
					collectPatternNames(out, d.id);
			}
			break;
		case "BlockStatement":
			for (const s of stmt.body)
				collectVarNamesInStatement(out, s);
			break;
		case "IfStatement":
			collectVarNamesInStatement(out, stmt.consequent);
			if (stmt.alternate != null)
				collectVarNamesInStatement(out, stmt.alternate);
			break;
		case "WithStatement":
		case "WhileStatement":
		case "DoWhileStatement":
		case "LabeledStatement":
			collectVarNamesInStatement(out, stmt.body);
			break;
		case "ForStatement":
			if (stmt.init != null && stmt.init.type === "VariableDeclaration" && stmt.init.kind === "var") {
				for (const d of stmt.init.declarations)
					collectPatternNames(out, d.id);
			}
			collectVarNamesInStatement(out, stmt.body);
			break;
		case "ForInStatement":
		case "ForOfStatement":
			if (stmt.left.type === "VariableDeclaration" && stmt.left.kind === "var") {
				for (const d of stmt.left.declarations)
					collectPatternNames(out, d.id);
			}
			collectVarNamesInStatement(out, stmt.body);
			break;
		case "SwitchStatement":
			for (const c of stmt.cases) {
				for (const s of c.consequent)
					collectVarNamesInStatement(out, s);
			}
			break;
		case "TryStatement":
			for (const s of stmt.block.body)
				collectVarNamesInStatement(out, s);
			if (stmt.handler != null) {
				for (const s of stmt.handler.body.body)
					collectVarNamesInStatement(out, s);
			}
			if (stmt.finalizer != null) {
				for (const s of stmt.finalizer.body)
					collectVarNamesInStatement(out, s);
			}
			break;
		default:
			break;
	}
}

function collectBlockLexicalNames(out: Set<string>, list: Statement[]): void {
	for (const s of list) {
		if (s.type === "VariableDeclaration" && s.kind !== "var") {
			for (const d of s.declarations)
				collectPatternNames(out, d.id);
		} else if ((s.type === "ClassDeclaration" || s.type === "FunctionDeclaration") && s.id != null) {
			out.add(s.id.name);
		}
	}
}

function applyEdits(src: string, edits: Edit[], offset: number = 0): string {
	if (edits.length === 0)
		return src;

	edits.sort((a, b) => {
		if (a.start !== b.start)
			return a.start - b.start;
		if (a.end !== b.end)
			return a.end - b.end;
		return a.order - b.order;
	});

	const parts: string[] = [];
	let cursor = 0;

	for (const e of edits) {
		const start = e.start - offset;
		const end = e.end - offset;
		if (start < cursor)
			continue; // guard against any unexpected duplicate span
		if (start > cursor)
			parts.push(src.slice(cursor, start));
		parts.push(e.text);
		cursor = end;
	}

	if (cursor < src.length)
		parts.push(src.slice(cursor));

	return parts.join("");
}

class Rewriter {
	private readonly js: string;
	private readonly activeTopScope: Set<string>;
	private readonly hoistedGlobals = new Set<string>();
	private readonly hoistedScope = new Set<string>();
	private readonly hoistedFunctions: { name: string; code: string }[] = [];
	private readonly scopeStack: Set<string>[] = [];
	private edits: Edit[] = [];

	constructor(js: string, existingScope?: Iterable<string>) {
		this.js = js;
		this.activeTopScope = new Set(existingScope);
	}

	private isTopScoped(name: string): boolean {
		if (!this.activeTopScope.has(name))
			return false;
		for (let i = this.scopeStack.length - 1; i >= 0; i--) {
			if (this.scopeStack[i].has(name))
				return false;
		}
		return true;
	}

	private pushScope(names: Set<string>): boolean {
		if (names.size === 0)
			return false;
		this.scopeStack.push(names);
		return true;
	}

	private popScope(pushed: boolean): void {
		if (pushed)
			this.scopeStack.pop();
	}

	private addEdit(start: number, end: number, text: string, order: number = 1): void {
		this.edits.push({ start, end, order, text });
	}

	rewriteProgram(prog: Program): string {
		const body = prog.body;

		// Strip trailing empty statements so `1 + 2;` returns `3`
		let lastIdx = body.length - 1;
		while (lastIdx >= 0 && body[lastIdx].type === "EmptyStatement")
			lastIdx--;

		if (lastIdx < 0)
			return "";

		const topFuncs = new Set<string>();

		// Pre-pass: collect top-level hoisted declarations
		for (let i = 0; i <= lastIdx; i++) {
			const stmt = body[i];
			switch (stmt.type) {
				case "FunctionDeclaration":
					if (stmt.id != null) {
						topFuncs.add(stmt.id.name);
						this.activeTopScope.delete(stmt.id.name);
					}
					break;
				case "ClassDeclaration":
					if (stmt.id != null) {
						this.hoistedScope.add(stmt.id.name);
						this.activeTopScope.add(stmt.id.name);
					}
					break;
				case "VariableDeclaration":
					if (stmt.kind === "var") {
						for (const d of stmt.declarations)
							collectPatternNames(this.hoistedGlobals, d.id);
					} else {
						for (const d of stmt.declarations)
							collectPatternNames(this.hoistedScope, d.id);
					}
					break;
				case "ImportDeclaration":
				case "ExportAllDeclaration":
				case "ExportNamedDeclaration":
				case "ExportDefaultDeclaration":
					break;
				default:
					collectVarNamesInStatement(this.hoistedGlobals, stmt);
					break;
			}
		}

		for (const name of this.hoistedScope)
			this.activeTopScope.add(name);
		for (const name of this.hoistedGlobals)
			this.activeTopScope.delete(name);

		for (let i = 0; i <= lastIdx; i++) {
			const stmt = body[i];
			const isLast = i === lastIdx;
			this.visitTopLevelStatement(stmt, isLast);
		}

		let prefix = "";
		if (this.hoistedGlobals.size > 0) {
			const args = Array.from(this.hoistedGlobals, (n) => JSON.stringify(n)).join(",");
			prefix += _module + ".global(" + args + ");\n";
		}
		if (this.hoistedScope.size > 0) {
			const args = Array.from(this.hoistedScope, (n) => JSON.stringify(n)).join(",");
			prefix += _module + ".scope(" + args + ");\n";
		}
		for (const fn of this.hoistedFunctions)
			prefix += fn.code + ";\n";

		// Remove trailing EmptyStatements after lastIdx? Leave or slice up to body[lastIdx].end
		const bodySrc = applyEdits(this.js.slice(0, body[lastIdx].end), this.edits, 0);
		return prefix + bodySrc;
	}

	private visitTopLevelStatement(stmt: Statement | Program["body"][number], isLast: boolean): void {
		switch (stmt.type) {
			case "FunctionDeclaration": {
				const prevEdits = this.edits;
				this.edits = [];
				this.visitFunction(stmt);
				const fnCode = applyEdits(this.js.slice(stmt.start, stmt.end), this.edits, stmt.start);
				this.edits = prevEdits;

				if (stmt.id != null) {
					const nameStr = JSON.stringify(stmt.id.name);
					this.hoistedFunctions.push({
						name: stmt.id.name,
						code: "delete " + _scope + "[" + nameStr + "];\nwindow[" + nameStr + "]=" + fnCode
					});
				}
				this.addEdit(stmt.start, stmt.end, "");
				break;
			}
			case "ClassDeclaration": {
				if (stmt.id != null) {
					this.addEdit(stmt.start, stmt.start, scopeRef(stmt.id.name) + "=", 1);
				}
				if (stmt.superClass != null)
					this.visitExpression(stmt.superClass);
				const frame = new Set<string>();
				if (stmt.id != null)
					frame.add(stmt.id.name);
				const pushed = this.pushScope(frame);
				this.visitClassBody(stmt.body.body);
				this.popScope(pushed);
				if (this.js.charCodeAt(stmt.end - 1) !== 59)
					this.addEdit(stmt.end, stmt.end, ";", 2);
				break;
			}
			case "VariableDeclaration":
				if (stmt.kind === "var")
					this.rewriteVarDeclaration(stmt, false);
				else
					this.rewriteTopLexicalDeclaration(stmt);
				break;
			case "ImportDeclaration":
			case "ExportAllDeclaration":
			case "ExportNamedDeclaration":
			case "ExportDefaultDeclaration":
				this.addEdit(stmt.start, stmt.end, "");
				break;
			case "ExpressionStatement":
				if (isLast)
					this.addEdit(stmt.start, stmt.start, "return ", 0);
				this.visitExpression(stmt.expression);
				if (isLast && this.js.charCodeAt(stmt.end - 1) !== 59)
					this.addEdit(stmt.end, stmt.end, ";", 2);
				break;
			default:
				this.visitStatement(stmt);
				break;
		}
	}

	private rewriteTopLexicalDeclaration(stmt: VariableDeclaration): void {
		const decls = stmt.declarations;
		if (decls.length === 0)
			return;

		// Remove `let ` / `const ` prefix up to first declarator
		this.addEdit(stmt.start, decls[0].start, "", 0);

		for (const d of decls) {
			if (d.id.type === "ObjectPattern")
				this.addEdit(d.start, d.start, "(", 2);

			this.visitTopDeclPattern(d.id);

			if (d.init != null)
				this.visitExpression(d.init);
			else
				this.addEdit(d.end, d.end, "=void 0", 0);

			if (d.id.type === "ObjectPattern")
				this.addEdit(d.end, d.end, ")", 1);
		}

		if (this.js.charCodeAt(stmt.end - 1) !== 59)
			this.addEdit(stmt.end, stmt.end, ";", 2);
	}

	private rewriteVarDeclaration(stmt: VariableDeclaration, inForInit: boolean): void {
		const decls = stmt.declarations;
		if (decls.length === 0)
			return;

		let hasInit = false;
		for (const d of decls) {
			if (d.init != null) {
				hasInit = true;
				break;
			}
		}

		if (!hasInit) {
			// Preserve existing global values; replace with `;` in statement position or empty in for(;;) init
			this.addEdit(stmt.start, stmt.end, inForInit ? "" : ";");
			return;
		}

		// Strip `var ` prefix
		this.addEdit(stmt.start, decls[0].start, "", 0);

		for (const d of decls) {
			if (d.init == null) {
				this.addEdit(d.start, d.end, "void 0");
			} else {
				if (!inForInit && d.id.type === "ObjectPattern")
					this.addEdit(d.start, d.start, "(", 2);

				this.visitLocalPattern(d.id);
				this.visitExpression(d.init);

				if (!inForInit && d.id.type === "ObjectPattern")
					this.addEdit(d.end, d.end, ")", 1);
			}
		}

		if (!inForInit && this.js.charCodeAt(stmt.end - 1) !== 59)
			this.addEdit(stmt.end, stmt.end, ";", 2);
	}

	private visitStatement(stmt: Statement): void {
		switch (stmt.type) {
			case "ExpressionStatement":
				this.visitExpression(stmt.expression);
				break;
			case "BlockStatement": {
				const frame = new Set<string>();
				collectBlockLexicalNames(frame, stmt.body);
				const pushed = this.pushScope(frame);
				for (const s of stmt.body)
					this.visitStatement(s);
				this.popScope(pushed);
				break;
			}
			case "EmptyStatement":
			case "DebuggerStatement":
			case "BreakStatement":
			case "ContinueStatement":
				break;
			case "WithStatement":
				this.visitExpression(stmt.object);
				this.visitStatement(stmt.body);
				break;
			case "ReturnStatement":
			case "ThrowStatement":
				if (stmt.argument != null)
					this.visitExpression(stmt.argument);
				break;
			case "LabeledStatement":
				this.visitStatement(stmt.body);
				break;
			case "IfStatement":
				this.visitExpression(stmt.test);
				this.visitStatement(stmt.consequent);
				if (stmt.alternate != null)
					this.visitStatement(stmt.alternate);
				break;
			case "SwitchStatement": {
				this.visitExpression(stmt.discriminant);
				const frame = new Set<string>();
				for (const c of stmt.cases)
					collectBlockLexicalNames(frame, c.consequent);
				const pushed = this.pushScope(frame);
				for (const c of stmt.cases) {
					if (c.test != null)
						this.visitExpression(c.test);
					for (const s of c.consequent)
						this.visitStatement(s);
				}
				this.popScope(pushed);
				break;
			}
			case "TryStatement": {
				const bFrame = new Set<string>();
				collectBlockLexicalNames(bFrame, stmt.block.body);
				let pushed = this.pushScope(bFrame);
				for (const s of stmt.block.body)
					this.visitStatement(s);
				this.popScope(pushed);

				if (stmt.handler != null) {
					const cFrame = new Set<string>();
					if (stmt.handler.param != null)
						collectPatternNames(cFrame, stmt.handler.param);
					collectBlockLexicalNames(cFrame, stmt.handler.body.body);
					pushed = this.pushScope(cFrame);
					if (stmt.handler.param != null)
						this.visitLocalPattern(stmt.handler.param);
					for (const s of stmt.handler.body.body)
						this.visitStatement(s);
					this.popScope(pushed);
				}

				if (stmt.finalizer != null) {
					const fFrame = new Set<string>();
					collectBlockLexicalNames(fFrame, stmt.finalizer.body);
					pushed = this.pushScope(fFrame);
					for (const s of stmt.finalizer.body)
						this.visitStatement(s);
					this.popScope(pushed);
				}
				break;
			}
			case "WhileStatement":
				this.visitExpression(stmt.test);
				this.visitStatement(stmt.body);
				break;
			case "DoWhileStatement":
				this.visitStatement(stmt.body);
				this.visitExpression(stmt.test);
				break;
			case "ForStatement": {
				const frame = new Set<string>();
				if (stmt.init != null && stmt.init.type === "VariableDeclaration" && stmt.init.kind !== "var") {
					for (const d of stmt.init.declarations)
						collectPatternNames(frame, d.id);
				}
				const pushed = this.pushScope(frame);
				if (stmt.init != null) {
					if (stmt.init.type === "VariableDeclaration") {
						if (stmt.init.kind === "var")
							this.rewriteVarDeclaration(stmt.init, true);
						else
							this.visitLocalVarDecls(stmt.init);
					} else {
						this.visitExpression(stmt.init);
					}
				}
				if (stmt.test != null)
					this.visitExpression(stmt.test);
				if (stmt.update != null)
					this.visitExpression(stmt.update);
				this.visitStatement(stmt.body);
				this.popScope(pushed);
				break;
			}
			case "ForInStatement":
			case "ForOfStatement": {
				const frame = new Set<string>();
				if (stmt.left.type === "VariableDeclaration" && stmt.left.kind !== "var") {
					for (const d of stmt.left.declarations)
						collectPatternNames(frame, d.id);
				}
				const pushed = this.pushScope(frame);
				if (stmt.left.type === "VariableDeclaration") {
					if (stmt.left.kind === "var") {
						// Strip `var ` only; never emit `= void 0` or parens in for-in/for-of
						this.addEdit(stmt.left.start, stmt.left.declarations[0].start, "", 0);
					}
					this.visitLocalVarDecls(stmt.left);
				} else {
					this.visitAssignPattern(stmt.left);
				}
				this.visitExpression(stmt.right);
				this.visitStatement(stmt.body);
				this.popScope(pushed);
				break;
			}
			case "VariableDeclaration":
				if (stmt.kind === "var")
					this.rewriteVarDeclaration(stmt, false);
				else
					this.visitLocalVarDecls(stmt);
				break;
			case "FunctionDeclaration":
				this.visitFunction(stmt);
				break;
			case "ClassDeclaration":
				this.visitClass(stmt);
				break;
			default:
				break;
		}
	}

	private visitLocalVarDecls(stmt: VariableDeclaration): void {
		for (const d of stmt.declarations) {
			this.visitLocalPattern(d.id);
			if (d.init != null)
				this.visitExpression(d.init);
		}
	}

	private visitFunction(fn: AcornFunction): void {
		const frame = new Set<string>();
		if (fn.id != null)
			frame.add(fn.id.name);
		for (const p of fn.params)
			collectPatternNames(frame, p);

		if (fn.body.type === "BlockStatement") {
			for (const s of fn.body.body)
				collectVarNamesInStatement(frame, s);
			collectBlockLexicalNames(frame, fn.body.body);
		}

		const pushed = this.pushScope(frame);
		for (const p of fn.params)
			this.visitLocalPattern(p);
		if (fn.body.type === "BlockStatement") {
			for (const s of fn.body.body)
				this.visitStatement(s);
		} else {
			this.visitExpression(fn.body);
		}
		this.popScope(pushed);
	}

	private visitClass(cls: Class): void {
		if (cls.superClass != null)
			this.visitExpression(cls.superClass);

		const frame = new Set<string>();
		if (cls.id != null)
			frame.add(cls.id.name);
		const pushed = this.pushScope(frame);
		this.visitClassBody(cls.body.body);
		this.popScope(pushed);
	}

	private visitClassBody(members: (MethodDefinition | PropertyDefinition | StaticBlock)[]): void {
		for (const m of members) {
			switch (m.type) {
				case "StaticBlock": {
					const frame = new Set<string>();
					for (const s of m.body)
						collectVarNamesInStatement(frame, s);
					collectBlockLexicalNames(frame, m.body);
					const pushed = this.pushScope(frame);
					for (const s of m.body)
						this.visitStatement(s);
					this.popScope(pushed);
					break;
				}
				case "MethodDefinition":
					if (m.computed)
						this.visitExpression(m.key as Expression);
					this.visitFunction(m.value);
					break;
				case "PropertyDefinition":
					if (m.computed)
						this.visitExpression(m.key as Expression);
					if (m.value != null)
						this.visitExpression(m.value);
					break;
			}
		}
	}

	private visitTopDeclPattern(pat: Pattern): void {
		switch (pat.type) {
			case "Identifier":
				this.addEdit(pat.start, pat.end, scopeRef(pat.name));
				break;
			case "RestElement":
				this.visitTopDeclPattern(pat.argument);
				break;
			case "ArrayPattern":
				for (const el of pat.elements) {
					if (el != null)
						this.visitTopDeclPattern(el);
				}
				break;
			case "ObjectPattern":
				for (const prop of pat.properties) {
					if (prop.type === "RestElement") {
						this.visitTopDeclPattern(prop.argument);
					} else {
						if (prop.computed)
							this.visitExpression(prop.key as Expression);
						if (prop.shorthand) {
							const target = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
							if (target.type === "Identifier")
								this.addEdit(target.start, target.end, target.name + ":" + scopeRef(target.name));
							if (prop.value.type === "AssignmentPattern")
								this.visitExpression(prop.value.right);
						} else {
							this.visitTopDeclPattern(prop.value);
						}
					}
				}
				break;
			case "AssignmentPattern":
				this.visitTopDeclPattern(pat.left);
				this.visitExpression(pat.right);
				break;
			default:
				break;
		}
	}

	private visitAssignPattern(pat: Pattern): void {
		switch (pat.type) {
			case "Identifier":
				if (this.isTopScoped(pat.name))
					this.addEdit(pat.start, pat.end, scopeRef(pat.name));
				break;
			case "MemberExpression":
				this.visitExpression(pat);
				break;
			case "RestElement":
				this.visitAssignPattern(pat.argument);
				break;
			case "ArrayPattern":
				for (const el of pat.elements) {
					if (el != null)
						this.visitAssignPattern(el);
				}
				break;
			case "ObjectPattern":
				for (const prop of pat.properties) {
					if (prop.type === "RestElement") {
						this.visitAssignPattern(prop.argument);
					} else {
						if (prop.computed)
							this.visitExpression(prop.key as Expression);
						if (prop.shorthand) {
							const target = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
							if (target.type === "Identifier" && this.isTopScoped(target.name))
								this.addEdit(target.start, target.end, target.name + ":" + scopeRef(target.name));
							if (prop.value.type === "AssignmentPattern")
								this.visitExpression(prop.value.right);
						} else {
							this.visitAssignPattern(prop.value);
						}
					}
				}
				break;
			case "AssignmentPattern":
				this.visitAssignPattern(pat.left);
				this.visitExpression(pat.right);
				break;
			default:
				break;
		}
	}

	private visitLocalPattern(pat: Pattern): void {
		switch (pat.type) {
			case "Identifier":
				break;
			case "RestElement":
				this.visitLocalPattern(pat.argument);
				break;
			case "ArrayPattern":
				for (const el of pat.elements) {
					if (el != null)
						this.visitLocalPattern(el);
				}
				break;
			case "ObjectPattern":
				for (const prop of pat.properties) {
					if (prop.type === "RestElement") {
						this.visitLocalPattern(prop.argument);
					} else {
						if (prop.computed)
							this.visitExpression(prop.key as Expression);
						this.visitLocalPattern(prop.value);
					}
				}
				break;
			case "AssignmentPattern":
				this.visitLocalPattern(pat.left);
				this.visitExpression(pat.right);
				break;
			default:
				break;
		}
	}

	private visitExpression(expr: Expression): void {
		switch (expr.type) {
			case "Identifier":
				if (this.isTopScoped(expr.name))
					this.addEdit(expr.start, expr.end, scopeRef(expr.name));
				break;
			case "Literal":
			case "ThisExpression":
				break;
			case "ArrayExpression":
				for (const el of expr.elements) {
					if (el != null) {
						if (el.type === "SpreadElement")
							this.visitExpression(el.argument);
						else
							this.visitExpression(el);
					}
				}
				break;
			case "ObjectExpression":
				for (const prop of expr.properties) {
					if (prop.type === "SpreadElement") {
						this.visitExpression(prop.argument);
					} else {
						if (prop.computed)
							this.visitExpression(prop.key as Expression);
						if (prop.shorthand) {
							if (prop.value.type === "Identifier" && this.isTopScoped(prop.value.name))
								this.addEdit(prop.value.start, prop.value.end, prop.value.name + ":" + scopeRef(prop.value.name));
						} else {
							this.visitExpression(prop.value);
						}
					}
				}
				break;
			case "FunctionExpression":
			case "ArrowFunctionExpression":
				this.visitFunction(expr);
				break;
			case "ClassExpression":
				this.visitClass(expr);
				break;
			case "UnaryExpression":
			case "UpdateExpression":
			case "AwaitExpression":
				this.visitExpression(expr.argument);
				break;
			case "ChainExpression":
			case "ParenthesizedExpression":
				this.visitExpression(expr.expression);
				break;
			case "YieldExpression":
				if (expr.argument != null)
					this.visitExpression(expr.argument);
				break;
			case "BinaryExpression":
			case "LogicalExpression":
				if (expr.left.type !== "PrivateIdentifier")
					this.visitExpression(expr.left);
				this.visitExpression(expr.right);
				break;
			case "AssignmentExpression":
				this.visitAssignPattern(expr.left);
				this.visitExpression(expr.right);
				break;
			case "MemberExpression":
				if (expr.object.type !== "Super")
					this.visitExpression(expr.object);
				if (expr.computed)
					this.visitExpression(expr.property as Expression);
				break;
			case "ConditionalExpression":
				this.visitExpression(expr.test);
				this.visitExpression(expr.consequent);
				this.visitExpression(expr.alternate);
				break;
			case "CallExpression":
			case "NewExpression":
				if (expr.callee.type !== "Super")
					this.visitExpression(expr.callee);
				for (const arg of expr.arguments) {
					if (arg.type === "SpreadElement")
						this.visitExpression(arg.argument);
					else
						this.visitExpression(arg);
				}
				break;
			case "SequenceExpression":
				for (const e of expr.expressions)
					this.visitExpression(e);
				break;
			case "TemplateLiteral":
				for (const e of expr.expressions)
					this.visitExpression(e);
				break;
			case "TaggedTemplateExpression":
				this.visitExpression(expr.tag);
				for (const e of expr.quasi.expressions)
					this.visitExpression(e);
				break;
			case "MetaProperty":
				if (expr.meta.name === "import" && expr.property.name === "meta")
					this.addEdit(expr.start, expr.end, _module + ".meta");
				break;
			case "ImportExpression":
				this.visitExpression(expr.source);
				if ((expr as any).options != null)
					this.visitExpression((expr as any).options);
				break;
			default:
				break;
		}
	}
}

export default function rewrite(js: string, existingScope?: Iterable<string>): string {
	let source = js;
	const trimmed = source.trim();
	if (trimmed.length === 0)
		return "";

	let ast: Program | null = null;

	// If input looks like a bare object literal `{ a: 1, b: 2 }`, evaluate as an object expression like DevTools
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		const wrapped = "(" + source + ")";
		try {
			const candidate = Parser.parse(wrapped, PARSE_OPTS);
			if (
				candidate.body.length === 1 &&
				candidate.body[0].type === "ExpressionStatement" &&
				candidate.body[0].expression.type === "ObjectExpression"
			) {
				source = wrapped;
				ast = candidate;
			}
		} catch {
			// Fall back to standard script parsing (e.g., block statements)
		}
	}

	if (ast == null)
		ast = Parser.parse(source, PARSE_OPTS);

	return new Rewriter(source, existingScope).rewriteProgram(ast);
}
