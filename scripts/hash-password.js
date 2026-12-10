// Prints the ADMIN_PASSWORD_HASH value for a new admin password.
// The password is typed without echo and never written to disk; only the hash is printed.
//   npm run hash-password            (asks twice)
import { hashPassword, passwordProblem } from '../lib/password.js';

const username = process.env.ADMIN_USERNAME || 'dtthang';

function ask(prompt) {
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

const first = await ask(`Mật khẩu mới cho admin "${username}": `);
const problem = passwordProblem(first, username);
if (problem) {
  console.error(problem);
  process.exit(1);
}
if ((await ask('Nhập lại mật khẩu: ')) !== first) {
  console.error('Hai lần nhập không khớp.');
  process.exit(1);
}
console.log('\nADMIN_PASSWORD_HASH (dán vào Cloudflare dưới dạng Secret, không commit):\n');
console.log(await hashPassword(first));
