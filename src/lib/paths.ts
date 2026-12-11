export function dataUrl(path: string): string {
  return `./${path.replace(/^\.\//, "")}`;
}
