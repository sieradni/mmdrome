import type { Plugin } from 'vite'

export interface ServiceWorkerBuild {
  version: string
  entry: string
  files: string[]
}

export function selectShellFiles(assets: string[]): string[]
export function entryScript(html: string): string
export function injectBuild(source: string, build: ServiceWorkerBuild): string
export function writeServiceWorker(outDir: string): void
export function serviceWorkerManifest(): Plugin
