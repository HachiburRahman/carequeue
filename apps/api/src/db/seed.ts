import { ensureDemoData } from './demo.js';
import { migrate } from './migrate.js';
import { pool } from './pool.js';

await migrate();
await ensureDemoData();
await pool.end();
console.log('Demo data ready.');
