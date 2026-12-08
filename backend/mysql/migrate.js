const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const mysql = require('mysql2/promise');
const { buildMysqlConfig } = require('../db/adapter');

async function migrateMysql() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const rawSql = fs.readFileSync(schemaPath, 'utf8');

  const cfg = buildMysqlConfig();
  const { database, ...serverCfg } = cfg;

  const conn = await mysql.createConnection({
    ...serverCfg,
    multipleStatements: true
  });

  try {
    console.log(`Connected to MySQL at ${cfg.host}:${cfg.port} (SSL: ${Boolean(cfg.ssl)})`);
    await conn.query(rawSql);
    console.log(`MySQL schema applied successfully for database '${database}'.`);
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  migrateMysql()
    .then(() => {
      if (process.argv.includes('--seed')) {
        process.env.DB_DIALECT = 'mysql';
        const { initDb } = require('../database');
        return initDb();
      }
      return undefined;
    })
    .then(() => {
      console.log('TransitOps MySQL migration complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('TransitOps MySQL migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { migrateMysql };
