import type { Plugin } from 'vite'

export interface ServiceWorkerBuild {
  version: string
  entry: string
  files: string[]
}

export function onlineOnlyChunks(bundle: Record<string, { type: string; moduleIds?: string[] }>): string[]
export function selectShellFiles(assets: string[], excluded?: string[]): string[]
export function entryScript(html: string): string
export function injectBuild(source: string, build: ServiceWorkerBuild): string
export function writeServiceWorker(outDir: string, excluded?: string[]): void
export function serviceWorkerManifest(): Plugin
export function missingShellFiles(
  base: string,
  get: (url: string) => Promise<{ ok: boolean; text(): Promise<string> }>,
): Promise<string[]>
