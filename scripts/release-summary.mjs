import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function summarize(log) {
  const groups = new Map([['功能', []], ['修复', []], ['维护与文档', []]]);
  const versions = [];
  for (const line of log.trim().split('\n')) {
    if (!line) continue;
    const [sha, ...rest] = line.split('\t');
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error('Expected full commit ID');
    const subject = rest.join(' ');
    const version = subject.match(/^chore(?:\(release\))?: (?:prepare v|bump version to v?)(\d+\.\d+\.\d+)\b/i);
    if (version) {
      versions.push('- v' + version[1] + ' · ' + sha);
      continue;
    }
    const kind = subject.split(/[:(]/)[0];
    const group = kind === 'feat' ? '功能' : kind === 'fix' ? '修复' : '维护与文档';
    const title = subject.replace(/^(?:feat|fix|test|docs|chore|refactor)(?:\([^)]*\))?:\s*/, '')
      .replace(/([\\\x60*_[\]<>~@])/g, '\\$1');
    groups.get(group).push('- ' + title + ' · ' + sha.slice(0, 10));
  }
  const sections = ['## 本次变更'];
  for (const [group, entries] of groups) {
    if (entries.length) sections.push('### ' + group + '\n\n' + entries.join('\n'));
  }
  if (versions.length) sections.push('<details><summary>调试构建与提交记录</summary>\n\n' + versions.join('\n') + '\n\n</details>');
  return sections.join('\n\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  const previous = git('tag', '--merged', 'HEAD', '--sort=-v:refname')
    .split('\n').find(tag => /^v\d+\.\d+\.\d+$/.test(tag) && git('rev-list', '-1', tag) !== head);
  const log = git('log', '--no-merges', '--format=%H%x09%s', previous ? previous + '..HEAD' : 'HEAD');
  process.stdout.write('\n' + summarize(log));
}
