const collator = new Intl.Collator(undefined, {numeric:true, sensitivity:'base'});
const pathDecoder = new TextDecoder();
const typesByExtension = new Map();
const categories = [
  ['image', 'Image', 'apng avif bmp gif heic heif ico jfif jpeg jpg jxl png raw svg tif tiff webp xcf'],
  ['video', 'Video', 'avi flv m2ts m4v mkv mov mp4 mpeg mpg ogv webm wmv'],
  ['model', '3D model', 'glb gltf obj ply stl'],
  ['audio', 'Audio', 'aac aif aiff alac caf flac m4a mid mp3 oga ogg opus wav weba wma'],
  ['pdf', 'PDF document', 'pdf'],
  ['document', 'Document', 'doc docx epub mobi odt pages rtf'],
  ['spreadsheet', 'Spreadsheet', 'csv numbers ods tsv xls xlsx'],
  ['presentation', 'Presentation', 'key odp ppt pptx'],
  ['archive', 'Archive', '7z bz2 deb gz rar rpm tar tgz txz xz zip zst'],
  ['code', 'Source code', 'c cc cpp cs css go h hpp html java js jsx kt lua mjs php pl py qml rb rs sh sql ts tsx vue zsh'],
  ['text', 'Text', 'conf env ini json log md mdown markdown mdx mkd rst text toml txt xml yaml yml'],
  ['binary', 'Executable', 'appimage bin dll exe msi so']
];
for (const [icon, label, extensions] of categories) {
  for (const ext of extensions.split(' ')) typesByExtension.set(ext, {icon, label, ext});
}
const nativeTypes = {
  4096:['special', 'Named pipe'],
  8192:['special', 'Character device'],
  24576:['special', 'Block device'],
  49152:['special', 'Socket']
};

export function fileType(item) {
  if (item.kind === 'folder') return {icon:'folder', label:'Folder'};
  if (item.kind === 'link') return {icon:'link', label:'Symbolic link'};
  const native = nativeTypes[item.mode & 0o170000];
  if (native) return {icon:native[0], label:native[1]};
  const name = item.name.toLowerCase();
  const ext = name.lastIndexOf('.') > 0 ? name.split('.').at(-1) : '';
  if (/^(dockerfile|makefile|cmakelists\.txt|\.gitignore|\.bashrc)$/.test(name)) return {icon:'code', label:'Source code'};
  if (/^(readme|license|copying|changelog)$/.test(name)) return {icon:'text', label:'Text'};
  if (typesByExtension.has(ext)) return typesByExtension.get(ext);
  if (item.mode & 0o111) return {icon:'binary', label:'Executable'};
  return {icon:'file', label:'File', ext};
}

export function fileBreadcrumbs(location) {
  const bytes = atob(location.ref.replaceAll('-', '+').replaceAll('_', '/'));
  const encode = value => btoa(value).replaceAll('+', '-').replaceAll('/', '_');
  const result = [{name:'/', path:'/', ref:encode('/')}];
  for (let end = 1; end <= bytes.length; end++) {
    if (end !== bytes.length && bytes[end] !== '/') continue;
    const prefix = bytes.slice(0, end);
    if (prefix === '/') continue;
    const path = pathDecoder.decode(Uint8Array.from(prefix, byte => byte.charCodeAt(0)));
    result.push({name:path.split('/').at(-1), path, ref:encode(prefix)});
  }
  return result;
}

export function fileEntry(location, item) {
  const parentPath = location.path;
  const path = parentPath.replace(/\/$/, '') + '/' + item.name;
  return {...item, parent:location.ref, parentPath, path, fileType:fileType(item)};
}

export function fileMatches(item, filter) {
  if (!filter.hidden && item.name.startsWith('.')) return false;
  if (filter.type && item.fileType.icon !== filter.type) return false;
  if (filter.after != null || filter.before != null) {
    if (!Number.isFinite(item.modified)) return false;
    if (filter.after != null && item.modified < filter.after) return false;
    if (filter.before != null && item.modified >= filter.before) return false;
  }
  const name = item.name.toLocaleLowerCase();
  return filter.words.every(word => name.includes(word));
}

export function compareFiles(a, b, {sort, descending, foldersFirst}) {
  if (foldersFirst && a.kind !== b.kind) {
    const order = Number(b.kind === 'folder') - Number(a.kind === 'folder');
    if (order) return order;
  }
  const get = item => {
    if (sort === 'type') return item.fileType.label;
    if (sort === 'size') return item.kind === 'folder' ? null : item.size;
    return item[sort];
  };
  const left = get(a), right = get(b);
  if ((left == null) !== (right == null)) return left == null ? 1 : -1;
  const order = typeof left === 'number' ? left - right : collator.compare(left ?? '', right ?? '');
  return order * (descending ? -1 : 1) || collator.compare(a.name, b.name) || collator.compare(a.path, b.path);
}
