// Laedt 15-Min-Kerzen der letzten ~45 Tage fuer die Indikator-Vorschau (preview-data/*.json)
import { mkdirSync, writeFileSync } from 'node:fs';
const { getHistoricalRates } = await import('dukascopy-node');
mkdirSync('preview-data', { recursive: true });
const to = new Date(), from = new Date(Date.now() - 45 * 864e5);
for (const ins of ['eurusd', 'usatechidxusd', 'xauusd']) {
  const d = await getHistoricalRates({ instrument: ins, dates: { from, to }, timeframe: 'm15', format: 'array', volumes: true, batchSize: 15, pauseBetweenBatchesMs: 200 });
  writeFileSync('preview-data/' + ins + '.json', JSON.stringify(d.map((x) => [x[0], x[1], x[2], x[3], x[4], x[5] || 0])));
  console.log(ins, d.length);
}
