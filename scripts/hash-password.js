// Prints a new admin credential hash (username + password hashed together).
// The password is typed without echo and never written to disk; only the hash is printed.
// Use it as the ADMIN_CREDENTIAL_HASH secret, or as BUILTIN_ADMIN_CREDENTIAL in worker/admin-credential.js.
//   npm run hash-password
import { createInterface } from 'node:readline/promises';
import { hashPassword, passwordProblem, credentialString } from '../lib/password.js';

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error('Chạy lệnh này trong cửa sổ dòng lệnh (terminal) để gõ mật khẩu.'));
      return;
    }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') { stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const username = (await rl.question('Tên đăng nhập admin: ')).trim();
rl.close();
if (!username || username.length > 60) {
  console.error('Tên đăng nhập cần từ 1 đến 60 ký tự.');
  process.exit(1);
}

const first = await askHidden('Mật khẩu mới: ');
const problem = passwordProblem(first, username);
if (problem) {
  console.error(problem);
  process.exit(1);
}
if ((await askHidden('Nhập lại mật khẩu: ')) !== first) {
  console.error('Hai lần nhập không khớp.');
  process.exit(1);
}
console.log('\nADMIN_CREDENTIAL_HASH (dán vào Cloudflare dưới dạng Secret):\n');
console.log(await hashPassword(credentialString(username, first)));
