/// <reference lib="es2020" />

declare global {
	export type nul = null | void | undefined;
	export type globalThis = typeof globalThis;
	export interface Window extends Record<any, any>, globalThis {
	}

	export const enum Constants {
		module = "module"
	}
}

export { };