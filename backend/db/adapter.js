const path = require('path');
const fs = require('fs');

let sqliteInstance = null;
let sqliteInstancePath = null;
let sqliteTxChain = Promise.resolve();
let mysqlPool = null;
let mysqlPoolKey = null;

function getDbDialect() {
  const dialect = (process.env.DB_DIALECT || 'sqlite').trim().toLowerCase();
  return dialect === 'mysql' ? 'mysql' : 'sqlite';
}

function getSqlitePath() {
  return process.env.SQLITE_DB_PATH
    ? path.resolve(process.env.SQLITE_DB_PATH)
    : path.join(__dirname, '..', 'database.sqlite');
}

function buildMysqlSslConfig() {
  if (process.env.MYSQL_SSL === 'false') {
    return undefined;
  }

  let ca;
  const rawCa = process.env.MYSQL_SSL_CA;
  if (rawCa && rawCa.trim()) {
    if (rawCa.includes('-----BEGIN')) {
      ca = rawCa.replace(/\\n/g, '\n');
    } else if (fs.existsSync(rawCa.trim())) {
      ca = fs.readFileSync(rawCa.trim(), 'utf8');
    }
  }

  const requireSsl =
    Boolean(ca) ||
    process.env.MYSQL_SSL === 'true' ||
    (process.env.MYSQL_SSL_MODE || '').toUpperCase() === 'REQUIRED' ||
    process.env.NODE_ENV === 'production';

  if (!requireSsl) {
    return undefined;
  }

  const ssl = {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: process.env.MYSQL_SSL_REJECT_UNAUTHORIZED !== 'false'
  };
  if (ca) {
    ssl.ca = ca;
  }
  return ssl;
}

function buildMysqlConfig() {
  const ssl = buildMysqlSslConfig();
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : 3306,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: url.pathname.replace(/^\//, '') || 'transitops_db',
      waitForConnections: true,
      connectionLimit: Number(process.env.MYSQL_POOL_LIMIT || 10),
      queueLimit: 0,
      ...(ssl ? { ssl } : {})
    };
  }

  return {
    host: (process.env.MYSQL_HOST || '127.0.0.1').trim(),
    port: Number((process.env.MYSQL_PORT || '3306').trim()),
    user: (process.env.MYSQL_USER || 'root').trim(),
    password: (process.env.MYSQL_PASSWORD || '').replace(/[\r\n]+/g, '').trim(),
    database: (process.env.MYSQL_DATABASE || 'transitops_db').trim(),
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_POOL_LIMIT || 10),
    queueLimit: 0,
    ...(ssl ? { ssl } : {})
  };
}

async function getSqliteDb() {
  const sqlite3 = require('sqlite3').verbose();
  const { open } = require('sqlite');
  const targetPath = getSqlitePath();
  if (sqliteInstance && sqliteInstancePath === targetPath) {
    return sqliteInstance;
  }
  if (sqliteInstance) {
    await sqliteInstance.close().catch(() => {});
    sqliteInstance = null;
  }
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const rawDb = await open({
    filename: targetPath,
    driver: sqlite3.Database
  });
  await rawDb.run('PRAGMA foreign_keys = ON;');
  sqliteInstancePath = targetPath;
  sqliteInstance = {
    dialect: 'sqlite',
    get: (sql, params = []) => rawDb.get(sql, params),
    all: (sql, params = []) => rawDb.all(sql, params),
    run: async (sql, params = []) => {
      const res = await rawDb.run(sql, params);
      return {
        lastID: res ? res.lastID : undefined,
        changes: res ? res.changes : 0
      };
    },
    exec: (sql) => rawDb.exec(sql),
    close: () => rawDb.close(),
    withTransaction: (fn) => runSqliteTransaction(sqliteInstance, fn)
  };
  return sqliteInstance;
}

function runSqliteTransaction(db, fn) {
  const runNext = async () => {
    await db.run('BEGIN TRANSACTION');
    try {
      const result = await fn(db);
      await db.run('COMMIT');
      return result;
    } catch (err) {
      await db.run('ROLLBACK').catch(() => {});
      throw err;
    }
  };

  const nextPromise = sqliteTxChain.then(runNext, runNext);
  sqliteTxChain = nextPromise.catch(() => {});
  return nextPromise;
}

function createMysqlExecutor(conn) {
  return {
    dialect: 'mysql',
    async get(sql, params = []) {
      const [rows] = await conn.execute(sql, params);
      return rows[0];
    },
    async all(sql, params = []) {
      const [rows] = await conn.execute(sql, params);
      return rows;
    },
    async run(sql, params = []) {
      const [result] = await conn.execute(sql, params);
      return {
        lastID: result.insertId,
        changes: result.affectedRows
      };
    }
  };
}

function getMysqlPool(customMysqlLib) {
  const cfg = buildMysqlConfig();
  const key = JSON.stringify({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    database: cfg.database,
    ssl: Boolean(cfg.ssl)
  });

  if (mysqlPool && mysqlPoolKey === key) {
    return mysqlPool;
  }

  const mysql = customMysqlLib || require('mysql2/promise');
  mysqlPool = mysql.createPool(cfg);
  mysqlPoolKey = key;
  return mysqlPool;
}

function createMysqlDbWrapper(pool) {
  const base = createMysqlExecutor(pool);
  return {
    ...base,
    async exec(sql) {
      const statements = sql
        .split(/;\s*(?:\r?\n|$)/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('--'));
      const conn = await pool.getConnection();
      try {
        for (const stmt of statements) {
          await conn.query(stmt);
        }
      } finally {
        conn.release();
      }
    },
    async withTransaction(fn) {
      const conn = await pool.getConnection();
      const tx = createMysqlExecutor(conn);
      await conn.beginTransaction();
      try {
        const result = await fn(tx);
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    }
  };
}

async function getDb() {
  if (getDbDialect() === 'mysql') {
    const pool = getMysqlPool();
    return createMysqlDbWrapper(pool);
  }
  return getSqliteDb();
}

async function withTransaction(fn) {
  const db = await getDb();
  return db.withTransaction(fn);
}

async function closeDb() {
  if (sqliteInstance) {
    await sqliteInstance.close().catch(() => {});
    sqliteInstance = null;
    sqliteInstancePath = null;
  }
  if (mysqlPool) {
    await mysqlPool.end().catch(() => {});
    mysqlPool = null;
    mysqlPoolKey = null;
  }
}

module.exports = {
  getDb,
  withTransaction,
  closeDb,
  getDbDialect,
  getSqlitePath,
  buildMysqlConfig,
  buildMysqlSslConfig,
  createMysqlDbWrapper
};
