export const BUILDING_EXPORT_SCRIPT = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const findMenu = () => document.querySelector('[data-test-id="buildings-select-menu"]');

  if (!findMenu()) console.log('פתחו את רשימת הבניינים ב-Visitt (יש 20 שניות)...');
  for (let i = 0; i < 100 && !findMenu(); i++) await sleep(200);
  const menu = findMenu();
  if (!menu) return console.error('רשימת "בחר בניין" לא נמצאה. פתחו אותה והריצו שוב.');
  if (menu.querySelector('input[role="searchbox"]')?.value.trim())
    return console.error('יש טקסט בשדה החיפוש. נקו אותו והריצו שוב.');
  const scroller = menu.querySelector('[data-slot="combobox-list"]');
  if (!scroller) return console.error('לא נמצאה הרשימה הנגללת בתוך "בחר בניין".');

  // הרשימה מציגה רק את השורות הגלויות, לכן גוללים ואוספים לפי מספר השורה
  const byIndex = new Map();
  const collect = () => {
    menu.querySelectorAll('[data-index]').forEach(row => {
      const name = row.querySelector('[role="option"] span.truncate')?.textContent.trim();
      if (name) byIndex.set(Number(row.getAttribute('data-index')), name);
    });
  };

  scroller.scrollTop = 0;
  await sleep(400);
  let atBottomRounds = 0;
  for (let i = 0; i < 2000 && atBottomRounds < 4; i++) {
    if (!findMenu()) return console.error('הרשימה נסגרה באמצע. פתחו אותה והריצו שוב.');
    collect();
    const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
    atBottomRounds = atBottom ? atBottomRounds + 1 : 0;
    scroller.scrollTop += Math.max(32, scroller.clientHeight * 0.6);
    await sleep(250);
  }
  collect();

  const indexes = [...byIndex.keys()].sort((a, b) => a - b);
  if (!indexes.length) return console.error('לא נמצאו בניינים ברשימה.');
  if (atBottomRounds < 4 || indexes.some((value, position) => value !== position))
    return console.error('לא כל הרשימה נאספה, ולכן לא ירד קובץ. הריצו שוב.');

  const names = indexes.map(i => byIndex.get(i)).filter(n => !/^(כל הבניינים|all buildings|все здания)$/i.test(n));
  console.table(names);

  const esc = v => \`"\${String(v).replace(/"/g, '""')}"\`;
  const csv = ['name,address', ...names.map(n => \`\${esc(n)},\`)].join('\\r\\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }));
  a.download = 'buildings.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);

  console.log(\`נאספו \${names.length} בניינים, הקובץ buildings.csv ירד\`);
})();
`;
