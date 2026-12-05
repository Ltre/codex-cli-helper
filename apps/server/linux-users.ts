import { readFile } from 'node:fs/promises';
export interface LinuxUser { uid: number; gid: number; username: string; home: string; shell: string; managed: boolean; rootGroup: boolean }
export function parseLinuxUsers(passwd: string, groups: string): LinuxUser[] {
  const rootMembers = new Set(groups.split('\n').filter(line => line.split(':')[2] === '0').flatMap(line => (line.split(':')[3] || '').split(',')));
  return passwd.split('\n').flatMap(line => {
    const [username, , uidText, gidText, comment, home, shell] = line.split(':');
    const uid = Number(uidText), gid = Number(gidText);
    if (!username || !uidText || !gidText || !Number.isInteger(uid) || !Number.isInteger(gid)) return [];
    return [{ username, uid, gid, home, shell, managed: comment === 'Codex Web customer' && /^codex-user-[a-z][a-z0-9-]{0,20}$/.test(username), rootGroup: gid === 0 || rootMembers.has(username) }];
  });
}
export async function linuxUsers() {
  if (process.platform !== 'linux') return [];
  const [passwd, group] = await Promise.all([readFile('/etc/passwd', 'utf8'), readFile('/etc/group', 'utf8')]);
  return parseLinuxUsers(passwd, group);
}
export const bindable = (u: LinuxUser) => u.uid >= 1000 && u.uid < 65534 && !u.rootGroup && u.shell === '/bin/bash' && !['codex-web-deploy', 'codex-web-gateway'].includes(u.username);
export const managedCustomer = (u: LinuxUser) => u.managed && bindable(u);
