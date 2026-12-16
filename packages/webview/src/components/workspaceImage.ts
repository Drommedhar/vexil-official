export interface ImageRoot {
  path: string;
  uri: string;
}

export function workspaceImage(source: string, root?: ImageRoot): string | undefined {
  if (/^data:image\/(?:png|gif|webp|jpeg|avif);base64,[a-z0-9+/=]+$/i.test(source)) return source;
  if (!root) return;
  let file: string;
  try {
    file = decodeURIComponent(source).replaceAll('\\', '/');
  } catch {
    return;
  }
  if (/^file:\/\/\//i.test(file)) file = file.slice(7);
  const prefix = root.path.replaceAll('\\', '/').replace(/\/$/, '') + '/';
  const windows = /^[a-z]:\//i.test(prefix);
  if (windows) file = file.replace(/^\/(?=[a-z]:\/)/i, '');
  if (windows ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix)) {
    file = file.slice(prefix.length);
  }
  if (/^\/|[:\x00-\x1f]/.test(file) || !/\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(file)) return;
  const parts = file.split('/').filter(part => part && part !== '.');
  if (parts.includes('..')) return;
  return root.uri.replace(/\/$/, '') + '/' + parts.map(encodeURIComponent).join('/');
}
