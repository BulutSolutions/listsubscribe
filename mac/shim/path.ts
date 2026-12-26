export const join = (...parts: string[]) => parts.join('/').replace(/\/{2,}/g, '/')
export const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
