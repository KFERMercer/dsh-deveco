export declare const SOURCE_DIR: string
export declare const PACKAGE_ROOT_FILES: string[]
export declare function isLinkLike(path: string): boolean
export declare function unlinkIfLinked(path: string): boolean
export declare function deploy(options?: {
  profileDir?: string
  quiet?: boolean
  log?: (line: string) => void
}): {
  profileDir: string
  packageDir: string
  version: string
  files: Record<string, number>
  manifests: Record<string, unknown>
}
