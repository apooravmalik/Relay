import path from 'node:path';

const CGROUP2_SUPER_MAGIC = 0x63677270;
function errno(code, syscall, target) { return Object.assign(new Error(`${code}: ${syscall} '${target}'`), { code, syscall, path: target }); }

// A small in-memory cgroup v2 hierarchy with the semantics Relay relies on:
//  - rmdir succeeds only for a group with no processes and no child groups (else EBUSY);
//  - a process can join only an existing group, and a group removed after a launcher opened it
//    refuses the join (ENODEV in the kernel; modeled as ENOENT);
//  - writing "1" to cgroup.kill kills every process in the group;
//  - permission failures and other faults can be injected per operation.
export class FakeCgroupFs {
  constructor(root = '/cg') {
    this.root = root; this.nextInode = 100; this.groups = new Map(); this.faults = []; this.calls = [];
    this.mount = { type: CGROUP2_SUPER_MAGIC };
    this.addGroup(root);
  }
  addGroup(directory) {
    if (this.groups.has(directory)) throw errno('EEXIST', 'mkdir', directory);
    const group = { ino: this.nextInode++, procs: new Set(), kills: 0 };
    this.groups.set(directory, group); return group;
  }
  // Test controls -----------------------------------------------------------------
  fail(operation, matcher, code, { times = Infinity } = {}) { this.faults.push({ operation, matcher, code, times }); }
  join(directory, pid) {
    const group = this.groups.get(directory);
    if (!group) throw errno('ENOENT', 'write', `${directory}/cgroup.procs`);
    group.procs.add(pid);
  }
  exit(directory, pid) { this.groups.get(directory)?.procs.delete(pid); }
  replace(directory) { this.groups.delete(directory); return this.addGroup(directory); }
  children(directory) { return [...this.groups.keys()].filter((key) => path.dirname(key) === directory && key !== directory); }
  // fs surface used by ExecutionScopes ------------------------------------------------
  check(operation, target) {
    this.calls.push([operation, target]);
    for (const fault of this.faults) {
      if (fault.operation !== operation || fault.times <= 0) continue;
      if (typeof fault.matcher === 'string' ? !target.endsWith(fault.matcher) : !fault.matcher.test(target)) continue;
      fault.times--; throw errno(fault.code, operation, target);
    }
  }
  split(target) {
    const name = path.basename(target);
    if (['cgroup.events', 'cgroup.procs', 'cgroup.kill'].includes(name)) return { directory: path.dirname(target), file: name };
    return { directory: target, file: null };
  }
  async access(target) { this.check('access', target); const { directory } = this.split(target); if (!this.groups.has(directory)) throw errno('ENOENT', 'access', target); }
  async mkdir(target) { this.check('mkdir', target); if (!this.groups.has(path.dirname(target))) throw errno('ENOENT', 'mkdir', target); this.addGroup(target); }
  async stat(target) { return this.lstat(target); }
  async lstat(target) {
    this.check('lstat', target);
    const group = this.groups.get(target);
    if (!group) throw errno('ENOENT', 'lstat', target);
    return { ino: group.ino, isDirectory: () => true, isSymbolicLink: () => false };
  }
  async realpath(target) { this.check('realpath', target); if (!this.groups.has(target)) throw errno('ENOENT', 'realpath', target); return target; }
  async statfs(target) { this.check('statfs', target); if (!this.groups.has(target)) throw errno('ENOENT', 'statfs', target); return this.mount; }
  async readFile(target) {
    this.check('readFile', target);
    if (target === '/proc/self/cgroup') return `0::${path.relative(this.root, this.base ?? this.root) ? `/${path.relative(this.root, this.base)}` : '/'}\n`;
    const { directory, file } = this.split(target);
    const group = this.groups.get(directory);
    if (!group || !file) throw errno('ENOENT', 'open', target);
    if (file === 'cgroup.events') return `populated ${group.procs.size ? 1 : 0}\nfrozen 0\n`;
    if (file === 'cgroup.procs') return [...group.procs].map(String).join('\n') + (group.procs.size ? '\n' : '');
    throw errno('EACCES', 'open', target);
  }
  async writeFile(target, data) {
    this.check('writeFile', target);
    const { directory, file } = this.split(target);
    const group = this.groups.get(directory);
    if (!group) throw errno('ENOENT', 'open', target);
    if (file !== 'cgroup.kill' || String(data) !== '1') throw errno('EINVAL', 'write', target);
    group.kills++; if (!this.immortal) group.procs.clear();
  }
  async rmdir(target) {
    this.check('rmdir', target);
    this.beforeRmdir?.(target);
    const group = this.groups.get(target);
    if (!group) throw errno('ENOENT', 'rmdir', target);
    if (group.procs.size || this.children(target).length) throw errno('EBUSY', 'rmdir', target);
    this.groups.delete(target);
  }
}
