// Reference executor for upstream `GorillaFileSystem`
// (`func_source_code/gorilla_file_system.py` at commit 6ea5797).
//
// State is a tree of File/Directory nodes whose directory contents keep
// insertion order (`Map`); the upstream long-context extension appends
// `FILE_CONTENT_EXTENSION` to files outside `FILES_TAIL_USED` and populates
// leaf directories with `POPULATE_FILE_EXTENSION`. Every error string matches
// the upstream shell-like diagnostics.

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { BFCL_LONG_CONTEXT } from './bfcl-long-context.js';

const stripTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
};

const stripSlashes = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(start, end);
};

const { FILE_CONTENT_EXTENSION, FILES_TAIL_USED, POPULATE_FILE_EXTENSION } = BFCL_LONG_CONTEXT;
const FILE_CONTENT_SUFFIX = FILE_CONTENT_EXTENSION as string;
const FILES_TAIL_USED_LIST = FILES_TAIL_USED as string[];
const POPULATE_FILE_LIST = POPULATE_FILE_EXTENSION as string[];

const splitLines = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};
const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

class FileNode {
  name: string;
  content: string;

  constructor(name: string, content = '') {
    this.name = name;
    this.content = content;
  }

  write(newContent: string): void {
    this.content = newContent;
  }

  read(): string {
    return this.content;
  }

  view(): { type: 'file'; name: string; content: string } {
    return { type: 'file', name: this.name, content: this.content };
  }
}

class DirectoryNode {
  name: string;
  parent: DirectoryNode | null;
  contents: Map<string, FileNode | DirectoryNode>;

  constructor(name: string, parent: DirectoryNode | null = null) {
    this.name = name;
    this.parent = parent;
    this.contents = new Map();
  }

  addFile(fileName: string, content = ''): void {
    if (this.contents.has(fileName)) {
      throw new Error(`File '${fileName}' already exists in directory '${this.name}'.`);
    }
    this.contents.set(fileName, new FileNode(fileName, content));
  }

  addDirectory(dirName: string): void {
    if (this.contents.has(dirName)) {
      throw new Error(`Directory '${dirName}' already exists in directory '${this.name}'.`);
    }
    this.contents.set(dirName, new DirectoryNode(dirName, this));
  }

  getItem(itemName: string): FileNode | DirectoryNode | undefined {
    return this.contents.get(itemName);
  }

  listContents(): string[] {
    return [...this.contents.keys()];
  }

  view(): { type: 'directory'; name: string; contents: Record<string, unknown> } {
    const contents: Record<string, unknown> = {};
    for (const [name, item] of this.contents) contents[name] = item.view();
    return { type: 'directory', name: this.name, contents };
  }
}

interface ScenarioFile {
  type: 'file';
  content: string;
  [key: string]: unknown;
}

interface ScenarioDirectory {
  type: 'directory';
  contents: Record<string, ScenarioNode>;
  [key: string]: unknown;
}

type ScenarioNode = ScenarioFile | ScenarioDirectory;
type NavigateError = { error: string };

const isValidName = (name: string): boolean => !/[|/\\?%*:"><]/.test(name);

export class GorillaFileSystem extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    pwd: [[]],
    ls: [['a'], { a: false }],
    cd: [['folder']],
    mkdir: [['dir_name']],
    touch: [['file_name']],
    echo: [['content', 'file_name'], { file_name: null }],
    cat: [['file_name']],
    find: [['path', 'name'], { path: '.', name: null }],
    wc: [['file_name', 'mode'], { mode: 'l' }],
    sort: [['file_name']],
    grep: [['file_name', 'pattern']],
    du: [['human_readable'], { human_readable: false }],
    tail: [['file_name', 'lines'], { lines: 10 }],
    diff: [['file_name1', 'file_name2']],
    mv: [['source', 'destination']],
    rm: [['file_name']],
    rmdir: [['dir_name']],
    cp: [['source', 'destination']],
  });

  long_context!: boolean;
  root!: DirectoryNode;
  _current_dir!: DirectoryNode;

  _loadScenario(scenario: Record<string, unknown>, longContext: boolean): void {
    this.long_context = longContext;
    this.root = new DirectoryNode('/', null);
    if (Object.prototype.hasOwnProperty.call(scenario, 'root')) {
      const rootSpec = scenario.root as Record<string, { contents: Record<string, ScenarioNode> }>;
      const rootKey = Object.keys(rootSpec)[0]!;
      const rootDir = new DirectoryNode(rootKey, null);
      this.root = this._loadDirectory(rootSpec[rootKey]!.contents, rootDir);
    }
    this._current_dir = this.root;
  }

  _loadDirectory(current: Record<string, ScenarioNode>, parent: DirectoryNode): DirectoryNode {
    let bottommost = true;
    for (const [dirName, data] of Object.entries(current)) {
      if (data.type === 'directory') {
        bottommost = false;
        const newDir = new DirectoryNode(dirName, parent);
        this._loadDirectory(data.contents, newDir);
        parent.contents.set(dirName, newDir);
      } else if (data.type === 'file') {
        let content = data.content;
        if (this.long_context && !FILES_TAIL_USED_LIST.includes(dirName)) {
          content += FILE_CONTENT_SUFFIX;
        }
        parent.contents.set(dirName, new FileNode(dirName, content));
      }
    }
    if (bottommost && this.long_context) this._populateDirectory(parent);
    return parent;
  }

  _populateDirectory(directory: DirectoryNode): void {
    for (const name of POPULATE_FILE_LIST) directory.addFile(name);
  }

  _navigateToDirectory(path: string | null | undefined): DirectoryNode | NavigateError {
    if (path === null || path === undefined || path === '.') return this._current_dir;
    const fromRoot = path.startsWith('/');
    const relative = stripSlashes(path);
    if (fromRoot && relative === '') return this.root;
    const dirs = relative.split('/');
    let temp = fromRoot ? this.root : this._current_dir;
    for (const dirName of dirs) {
      const next = temp.getItem(dirName);
      if (next instanceof DirectoryNode) temp = next;
      else return { error: `cd: '${path}': No such file or directory` };
    }
    return temp;
  }

  pwd(): Record<string, unknown> {
    const path: string[] = [];
    let dir: DirectoryNode | null = this._current_dir;
    while (dir !== null) {
      path.push(dir.name);
      dir = dir.parent;
    }
    return { current_working_directory: `/${path.reverse().join('/')}` };
  }

  ls(a = false): Record<string, unknown> {
    let contents = this._current_dir.listContents();
    if (!a) contents = contents.filter((item) => !item.startsWith('.'));
    return { current_directory_content: contents };
  }

  cd(folder: string): Record<string, unknown> {
    let target = stripTrailingSlashes(String(folder));
    if (target === '') target = '/';
    if (!['.', '..', '/'].includes(target) && target.includes('/')) {
      return { error: `cd: ${target}: Unsupported path. Only one folder level at a time is supported.` };
    }
    if (target === '..') {
      if (this._current_dir.parent !== null) {
        this._current_dir = this._current_dir.parent;
      } else if (this._current_dir === this.root) {
        return { error: 'Current directory is already the root. Cannot go back.' };
      }
      return {};
    }
    const next = this._navigateToDirectory(target);
    if (!(next instanceof DirectoryNode)) return next;
    this._current_dir = next;
    return { current_working_directory: next.name };
  }

  mkdir(dirName: string): Record<string, unknown> | null {
    if (!isValidName(dirName)) {
      return { error: `mkdir: cannot create directory '${dirName}': Invalid character` };
    }
    if (this._current_dir.contents.has(dirName)) {
      return { error: `mkdir: cannot create directory '${dirName}': File exists` };
    }
    this._current_dir.addDirectory(dirName);
    return null;
  }

  touch(fileName: string): Record<string, unknown> | null {
    if (!isValidName(fileName)) {
      return { error: `touch: cannot touch '${fileName}': Invalid character` };
    }
    if (this._current_dir.contents.has(fileName)) {
      return { error: `touch: cannot touch '${fileName}': File exists` };
    }
    this._current_dir.addFile(fileName);
    return null;
  }

  echo(content: string, fileName: string | null = null): Record<string, unknown> | null {
    if (fileName === null) return { terminal_output: content };
    if (!isValidName(fileName)) {
      return { error: `echo: cannot write to '${fileName}': Invalid character` };
    }
    if (fileName) {
      const item = this._current_dir.getItem(fileName);
      if (!this._current_dir.contents.has(fileName)) {
        return { error: `echo: cannot write to '${fileName}': No such file` };
      }
      if (!(item instanceof FileNode)) throw new Error(`'Directory' object has no attribute '_write'`);
      item.write(content);
    } else {
      return { terminal_output: content };
    }
    return null;
  }

  cat(fileName: string): Record<string, unknown> {
    if (!isValidName(fileName)) return { error: `cat: '${fileName}': Invalid character` };
    if (this._current_dir.contents.has(fileName)) {
      const item = this._current_dir.getItem(fileName);
      if (item instanceof FileNode) return { file_content: item.read() };
      return { error: `cat: '${fileName}': Is a directory` };
    }
    return { error: `cat: '${fileName}': No such file or directory` };
  }

  find(path: string = '.', name: string | null = null): Record<string, unknown> {
    const matches: string[] = [];
    const target = this._navigateToDirectory(path);
    if (!(target instanceof DirectoryNode)) {
      return { error: target.error.replace('cd:', 'find:') };
    }
    const walk = (directory: DirectoryNode, basePath: string): void => {
      for (const [itemName, item] of directory.contents) {
        const itemPath = `${basePath}/${itemName}`;
        if (name === null || itemName.includes(name)) matches.push(itemPath);
        if (item instanceof DirectoryNode) walk(item, itemPath);
      }
    };
    walk(target, stripTrailingSlashes(String(path)));
    return { matches };
  }

  wc(fileName: string, mode: string = 'l'): Record<string, unknown> {
    if (!['l', 'w', 'c'].includes(mode)) return { error: `wc: invalid mode '${mode}'` };
    if (this._current_dir.contents.has(fileName)) {
      const file = this._current_dir.getItem(fileName);
      if (file instanceof FileNode) {
        const content = file.read();
        if (mode === 'l') return { count: splitLines(content).length, type: 'lines' };
        if (mode === 'w') return { count: content.split(/\s+/).filter(Boolean).length, type: 'words' };
        return { count: [...content].length, type: 'characters' };
      }
    }
    return { error: `wc: ${fileName}: No such file or directory` };
  }

  sort(fileName: string): Record<string, unknown> {
    if (this._current_dir.contents.has(fileName)) {
      const file = this._current_dir.getItem(fileName);
      if (file instanceof FileNode) {
        const sorted = splitLines(file.read()).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        return { sorted_content: sorted.join('\n') };
      }
    }
    return { error: `sort: ${fileName}: No such file or directory` };
  }

  grep(fileName: string, pattern: string): Record<string, unknown> {
    if (this._current_dir.contents.has(fileName)) {
      const file = this._current_dir.getItem(fileName);
      if (file instanceof FileNode) {
        const lines = splitLines(file.read()).filter((line) => line.includes(pattern));
        return { matching_lines: lines };
      }
    }
    return { error: `grep: ${fileName}: No such file or directory` };
  }

  du(humanReadable = false): Record<string, unknown> {
    const sizeOf = (item: FileNode | DirectoryNode): number => {
      if (item instanceof FileNode) return utf8Length(item.read());
      let sum = 0;
      for (const child of item.contents.values()) sum += sizeOf(child);
      return sum;
    };
    const target = this._current_dir;
    const total = sizeOf(target);
    let sizeText: string;
    if (humanReadable) {
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
      let value = total;
      let unitIndex = 0;
      while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
      }
      sizeText = `${value.toFixed(2)} ${units[unitIndex]}`;
    } else {
      sizeText = `${total} bytes`;
    }
    return { disk_usage: sizeText };
  }

  tail(fileName: string, lines: number = 10): Record<string, unknown> {
    if (this._current_dir.contents.has(fileName)) {
      const file = this._current_dir.getItem(fileName);
      if (file instanceof FileNode) {
        const content = splitLines(file.read());
        const count = lines > content.length ? content.length : lines;
        const last = count === 0 ? content : content.slice(content.length - count);
        return { last_lines: last.join('\n') };
      }
    }
    return { error: `tail: ${fileName}: No such file or directory` };
  }

  diff(fileName1: string, fileName2: string): Record<string, unknown> {
    if (this._current_dir.contents.has(fileName1) && this._current_dir.contents.has(fileName2)) {
      const file1 = this._current_dir.getItem(fileName1);
      const file2 = this._current_dir.getItem(fileName2);
      if (file1 instanceof FileNode && file2 instanceof FileNode) {
        const left = splitLines(file1.read());
        const right = splitLines(file2.read());
        const diffLines: string[] = [];
        for (let at = 0; at < Math.min(left.length, right.length); at += 1) {
          if (left[at] !== right[at]) diffLines.push(`- ${left[at]}\n+ ${right[at]}`);
        }
        return { diff_lines: diffLines.join('\n') };
      }
    }
    return { error: `diff: ${fileName1} or ${fileName2}: No such file or directory` };
  }

  mv(source: string, destination: string): Record<string, unknown> {
    if (!this._current_dir.contents.has(source)) {
      return { error: `mv: cannot move '${source}': No such file or directory` };
    }
    const item = this._current_dir.getItem(source)!;
    if (destination.includes('/')) {
      return { error: 'mv: path not allowed in destination. Provide only a file or directory name.' };
    }
    if (this._current_dir.contents.has(destination)) {
      const destItem = this._current_dir.getItem(destination);
      if (destItem instanceof DirectoryNode) {
        if (destItem.contents.has(source)) {
          return { error: `mv: cannot move '${source}' to '${destination}/${source}': File exists` };
        }
        this._current_dir.contents.delete(source);
        if (item instanceof FileNode) {
          destItem.addFile(source, item.content);
        } else {
          destItem.addDirectory(source);
          const moved = destItem.contents.get(source);
          if (moved instanceof DirectoryNode) moved.contents = item.contents;
        }
        return { result: `'${source}' moved to '${destination}/${source}'` };
      }
      return { error: `mv: cannot move '${source}' to '${destination}': Not a directory` };
    }
    this._current_dir.contents.delete(source);
    if (item instanceof FileNode) {
      this._current_dir.addFile(destination, item.content);
    } else {
      this._current_dir.addDirectory(destination);
      const moved = this._current_dir.contents.get(destination);
      if (moved instanceof DirectoryNode) moved.contents = item.contents;
    }
    return { result: `'${source}' moved to '${destination}'` };
  }

  rm(fileName: string): Record<string, unknown> {
    if (!this._current_dir.contents.has(fileName)) {
      return { error: `rm: cannot remove '${fileName}': No such file or directory` };
    }
    this._current_dir.contents.delete(fileName);
    return { result: `'${fileName}' removed` };
  }

  rmdir(dirName: string): Record<string, unknown> {
    if (this._current_dir.contents.has(dirName)) {
      const item = this._current_dir.getItem(dirName);
      if (item instanceof DirectoryNode) {
        if (item.contents.size > 0) {
          return { error: `rmdir: cannot remove '${dirName}': Directory not empty` };
        }
        this._current_dir.contents.delete(dirName);
        return { result: `'${dirName}' removed` };
      }
      return { error: `rmdir: cannot remove '${dirName}': Not a directory` };
    }
    return { error: `rmdir: cannot remove '${dirName}': No such file or directory` };
  }

  cp(source: string, destination: string): Record<string, unknown> {
    if (!this._current_dir.contents.has(source)) {
      return { error: `cp: cannot copy '${source}': No such file or directory` };
    }
    const item = this._current_dir.getItem(source)!;
    if (destination.includes('/')) {
      return { error: 'cp: path not allowed in destination. Provide only a file or directory name.' };
    }
    if (this._current_dir.contents.has(destination)) {
      const destItem = this._current_dir.getItem(destination);
      if (destItem instanceof DirectoryNode) {
        if (destItem.contents.has(`${destination}/${source}`)) {
          return { error: `cp: cannot copy '${source}' to '${destination}/${source}': File exists` };
        }
        if (item instanceof FileNode) {
          destItem.addFile(source, item.content);
        } else {
          destItem.addDirectory(source);
          const copied = destItem.contents.get(source);
          if (copied instanceof DirectoryNode) copied.contents = new Map(item.contents);
        }
        return { result: `'${source}' copied to '${destination}/${source}'` };
      }
      return { error: `cp: cannot copy '${source}' to '${destination}': Not a directory` };
    }
    if (item instanceof FileNode) {
      this._current_dir.addFile(destination, item.content);
    } else {
      this._current_dir.addDirectory(destination);
      const copied = this._current_dir.contents.get(destination);
      if (copied instanceof DirectoryNode) copied.contents = new Map(item.contents);
    }
    return { result: `'${source}' copied to '${destination}'` };
  }

  override stateView(): Record<string, unknown> {
    return { root: this.root.view(), long_context: this.long_context };
  }
}
