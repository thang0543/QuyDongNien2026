// Fills an EMPTY data folder with three months of sample entries. Refuses to touch existing data.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../lib/store.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const store = await new Store(dataDir).init();
if (store.db.entries.length > 0) {
  console.error(`Thư mục ${dataDir} đã có dữ liệu; bỏ qua để không ghi đè.`);
  process.exit(1);
}

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const friends = ['Lan', 'Minh', 'Tú', 'Hà', 'Khoa'];
const meals = [
  ['Lẩu Thái quán Cô Ba', 650_000, 1_100_000],
  ['Bún chả Hàng Mành', 250_000, 400_000],
  ['Ốc Oanh Vĩnh Khánh', 500_000, 900_000],
  ['Nướng Hàn Quốc Gogi', 900_000, 1_500_000],
  ['Bia hơi tối thứ Sáu', 400_000, 800_000],
  ['Cà phê sáng Chủ nhật', 150_000, 250_000],
  ['Phở Thìn Lò Đúc', 250_000, 350_000],
  ['Trà sữa sau giờ làm', 120_000, 220_000],
];

const today = new Date();
const months = [2, 1, 0].map((back) => new Date(today.getFullYear(), today.getMonth() - back, 1));
const iso = (d, day) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

let count = 0;
for (const m of months) {
  const isCurrent = m.getMonth() === today.getMonth() && m.getFullYear() === today.getFullYear();
  const lastDay = isCurrent ? today.getDate() : new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  for (const name of friends) {
    if (isCurrent && name === 'Khoa') continue; // someone always pays late
    await store.create({ kind: 'gop', date: iso(m, Math.min(lastDay, 1 + Math.floor(rand() * 3))), amount: 800_000, note: '', person: name }, 'seed');
    count++;
  }
  const n = isCurrent ? 3 : 5 + Math.floor(rand() * 2);
  for (let i = 0; i < n; i++) {
    const [note, min, max] = pick(meals);
    await store.create({
      kind: 'chi',
      date: iso(m, Math.min(lastDay, 3 + Math.floor(rand() * 26))),
      amount: Math.round((min + rand() * (max - min)) / 10_000) * 10_000,
      note,
      person: rand() < 0.6 ? pick(friends) : '',
    }, 'seed');
    count++;
  }
}
console.log(`Đã tạo ${count} khoản mẫu trong ${dataDir}`);
