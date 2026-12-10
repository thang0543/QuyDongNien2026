// Runtime-neutral ledger logic shared by the Node server (lib/store.js) and the Cloudflare Worker.

const newestFirst = (a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1);

/** The only fields a client ever sees: storage keys, file paths and MIME types stay server-side. */
export function publicEntry(e) {
  return {
    id: e.id,
    kind: e.kind,
    date: e.date,
    amount: e.amount,
    note: e.note,
    person: e.person,
    photos: e.photos.map((p) => ({ id: p.id, name: p.name, size: p.size })),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    version: e.version,
  };
}

/** Balance is always over every entry; period totals, people and items follow the filters. */
export function summarize(entries, query) {
  let balance = 0;
  let gop = 0;
  let chi = 0;
  const people = new Map();
  const names = new Set();
  for (const e of entries) {
    balance += e.kind === 'gop' ? e.amount : -e.amount;
    if (e.person) names.add(e.person);
    if (query.month && !e.date.startsWith(query.month)) continue;
    if (e.kind === 'gop') gop += e.amount;
    else chi += e.amount;
    if (e.person) {
      const key = e.person.toLocaleLowerCase('vi');
      const p = people.get(key) || { name: e.person, gop: 0, paid: 0 };
      if (e.kind === 'gop') p.gop += e.amount;
      else p.paid += e.amount;
      people.set(key, p);
    }
  }

  const needle = query.q.toLocaleLowerCase('vi');
  const who = query.person.toLocaleLowerCase('vi');
  const items = entries
    .filter((e) => {
      if (query.month && !e.date.startsWith(query.month)) return false;
      if (query.kind && e.kind !== query.kind) return false;
      if (who && e.person.toLocaleLowerCase('vi') !== who) return false;
      if (needle && !`${e.note} ${e.person} ${e.amount}`.toLocaleLowerCase('vi').includes(needle)) return false;
      return true;
    })
    .sort(newestFirst);

  return {
    balance,
    period: { gop, chi },
    people: [...people.values()].sort((a, b) => b.gop - a.gop || a.name.localeCompare(b.name, 'vi')),
    names: [...names].sort((a, b) => a.localeCompare(b, 'vi')),
    total: items.length,
    items: items.slice(query.offset, query.offset + query.limit).map(publicEntry),
  };
}
