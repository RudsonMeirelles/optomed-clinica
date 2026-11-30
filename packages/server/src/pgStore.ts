import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';

let pool: Pool | null = null;
let pgReady = false;

export function isPgEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

function getPool(): Pool | null {
  if (!isPgEnabled()) return null;
  if (!pool) {
    const connStr = process.env.DATABASE_URL!.trim();
    const isLocal = connStr.includes('localhost') || connStr.includes('127.0.0.1');
    pool = new Pool({
      connectionString: connStr,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000
    });
    pool.on('error', (err) => {
      console.warn('[PgStore] Erro inesperado no pool PostgreSQL:', err.message);
    });
  }
  return pool;
}

export async function initPgStore(
  dataDir: string,
  validEntities: string[],
  onHydrated?: (clinicId: string, entity: string, data: any[]) => void
): Promise<void> {
  const pgPool = getPool();
  if (!pgPool) {
    console.log('[PgStore] DATABASE_URL não configurada — usando armazenamento local em disco.');
    return;
  }

  try {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS optomed_store (
        clinic_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        data JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (clinic_id, entity)
      );
    `);
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS optomed_tombstones (
        clinic_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (clinic_id, entity)
      );
    `);

    // 1. Hidrata o disco/cache local com tudo que já está salvo no PostgreSQL
    const storeRes = await pgPool.query('SELECT clinic_id, entity, data FROM optomed_store');
    const existingKeys = new Set<string>();

    for (const row of storeRes.rows) {
      const clinicId = row.clinic_id;
      const entity = row.entity;
      const data = Array.isArray(row.data) ? row.data : [];
      existingKeys.add(`${clinicId}__${entity}`);

      const clinicDir = path.join(dataDir, clinicId);
      if (!fs.existsSync(clinicDir)) fs.mkdirSync(clinicDir, { recursive: true });
      fs.writeFileSync(path.join(clinicDir, `${entity}.json`), JSON.stringify(data, null, 2), 'utf-8');
      if (onHydrated) onHydrated(clinicId, entity, data);
    }

    const tombRes = await pgPool.query('SELECT clinic_id, entity, data FROM optomed_tombstones');
    for (const row of tombRes.rows) {
      const clinicId = row.clinic_id;
      const entity = row.entity;
      const data = row.data && typeof row.data === 'object' ? row.data : {};
      const clinicDir = path.join(dataDir, clinicId);
      if (!fs.existsSync(clinicDir)) fs.mkdirSync(clinicDir, { recursive: true });
      fs.writeFileSync(path.join(clinicDir, `${entity}.tombstones.json`), JSON.stringify(data, null, 2), 'utf-8');
    }

    // 2. Seed inicial: se alguma clínica/entidade existe em disco mas ainda não existe no PostgreSQL, sobe para o banco
    if (fs.existsSync(dataDir)) {
      const entries = fs.readdirSync(dataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'backups') continue;
        const clinicId = entry.name;
        const clinicDir = path.join(dataDir, clinicId);

        for (const entity of validEntities) {
          const key = `${clinicId}__${entity}`;
          if (existingKeys.has(key)) continue;

          const filePath = path.join(clinicDir, `${entity}.json`);
          if (fs.existsSync(filePath)) {
            try {
              const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              if (Array.isArray(raw) && raw.length > 0) {
                await pgPool.query(
                  `INSERT INTO optomed_store (clinic_id, entity, data, updated_at)
                   VALUES ($1, $2, $3::jsonb, NOW())
                   ON CONFLICT (clinic_id, entity) DO NOTHING`,
                  [clinicId, entity, JSON.stringify(raw)]
                );
              }
            } catch {}
          }
        }
      }
    }

    pgReady = true;
    console.log(`[PgStore] PostgreSQL conectado e sincronizado (${storeRes.rows.length} coleções carregadas da nuvem).`);
  } catch (err: any) {
    console.error('[PgStore] Falha ao inicializar PostgreSQL:', err?.message || err);
  }
}

export function saveToPgStore(clinicId: string, entity: string, data: any[]): void {
  if (!pgReady) return;
  const pgPool = getPool();
  if (!pgPool) return;
  pgPool
    .query(
      `INSERT INTO optomed_store (clinic_id, entity, data, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (clinic_id, entity)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [clinicId, entity, JSON.stringify(data)]
    )
    .catch((err) => {
      console.warn(`[PgStore] Erro ao salvar ${clinicId}/${entity}:`, err.message);
    });
}

export function saveTombstoneToPgStore(clinicId: string, entity: string, stones: Record<string, string>): void {
  if (!pgReady) return;
  const pgPool = getPool();
  if (!pgPool) return;
  pgPool
    .query(
      `INSERT INTO optomed_tombstones (clinic_id, entity, data, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (clinic_id, entity)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [clinicId, entity, JSON.stringify(stones)]
    )
    .catch((err) => {
      console.warn(`[PgStore] Erro ao salvar tombstone ${clinicId}/${entity}:`, err.message);
    });
}
