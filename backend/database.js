const bcrypt = require('bcryptjs');
const { getDb, withTransaction, getDbDialect, closeDb } = require('./db/adapter');

async function initSqliteSchema(db) {
  await db.run('PRAGMA foreign_keys = ON;');

  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('Fleet Manager', 'Driver', 'Safety Officer', 'Financial Analyst')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_jti TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      registration_number TEXT UNIQUE NOT NULL,
      name_model TEXT NOT NULL,
      type TEXT NOT NULL,
      max_load_capacity REAL NOT NULL,
      odometer REAL NOT NULL DEFAULT 0,
      acquisition_cost REAL NOT NULL DEFAULT 0,
      region TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'On Trip', 'In Shop', 'Retired'))
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      license_number TEXT UNIQUE NOT NULL,
      license_category TEXT NOT NULL,
      license_expiry_date TEXT NOT NULL,
      contact_number TEXT NOT NULL,
      safety_score INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'On Trip', 'Off Duty', 'Suspended'))
    );

    CREATE TABLE IF NOT EXISTS trips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      destination TEXT NOT NULL,
      vehicle_id INTEGER NOT NULL,
      driver_id INTEGER NOT NULL,
      cargo_weight REAL NOT NULL,
      planned_distance REAL NOT NULL,
      revenue REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Dispatched', 'Completed', 'Cancelled')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE RESTRICT,
      FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS maintenance_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Closed')),
      cost REAL NOT NULL DEFAULT 0,
      start_date TEXT NOT NULL,
      end_date TEXT,
      notes TEXT,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS fuel_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL,
      trip_id INTEGER,
      liters REAL NOT NULL,
      cost REAL NOT NULL,
      date TEXT NOT NULL,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE,
      FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('Tolls', 'Maintenance', 'Insurance', 'Other')),
      cost REAL NOT NULL,
      date TEXT NOT NULL,
      description TEXT,
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_jti ON sessions(token_jti);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_hash ON password_reset_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_vehicles_status ON vehicles(status);
    CREATE INDEX IF NOT EXISTS idx_vehicles_type_region ON vehicles(type, region);
    CREATE INDEX IF NOT EXISTS idx_drivers_status ON drivers(status);
    CREATE INDEX IF NOT EXISTS idx_drivers_expiry ON drivers(license_expiry_date);
    CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status);
    CREATE INDEX IF NOT EXISTS idx_trips_vehicle_status ON trips(vehicle_id, status);
    CREATE INDEX IF NOT EXISTS idx_trips_driver_status ON trips(driver_id, status);
    CREATE INDEX IF NOT EXISTS idx_maint_vehicle_status ON maintenance_logs(vehicle_id, status);
    CREATE INDEX IF NOT EXISTS idx_fuel_vehicle_date ON fuel_logs(vehicle_id, date);
    CREATE INDEX IF NOT EXISTS idx_expenses_vehicle_date ON expenses(vehicle_id, date);
  `);
}

async function initMysqlSchema(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(191) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role ENUM('Fleet Manager', 'Driver', 'Safety Officer', 'Financial Analyst') NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_users_role (role)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      token_jti VARCHAR(64) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      revoked TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sessions_user_id (user_id),
      INDEX idx_sessions_jti_revoked (token_jti, revoked),
      INDEX idx_sessions_expires_at (expires_at),
      CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      used TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pwd_reset_user_id (user_id),
      INDEX idx_pwd_reset_hash_used (token_hash, used),
      INDEX idx_pwd_reset_expires_at (expires_at),
      CONSTRAINT fk_pwd_reset_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS vehicles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      registration_number VARCHAR(64) NOT NULL UNIQUE,
      name_model VARCHAR(120) NOT NULL,
      type VARCHAR(64) NOT NULL,
      max_load_capacity DOUBLE NOT NULL,
      odometer DOUBLE NOT NULL DEFAULT 0,
      acquisition_cost DOUBLE NOT NULL DEFAULT 0,
      region VARCHAR(64) NOT NULL,
      status ENUM('Available', 'On Trip', 'In Shop', 'Retired') NOT NULL DEFAULT 'Available',
      INDEX idx_vehicles_status (status),
      INDEX idx_vehicles_type_region (type, region)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS drivers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      license_number VARCHAR(64) NOT NULL UNIQUE,
      license_category VARCHAR(64) NOT NULL,
      license_expiry_date VARCHAR(10) NOT NULL,
      contact_number VARCHAR(32) NOT NULL,
      safety_score INT NOT NULL DEFAULT 100,
      status ENUM('Available', 'On Trip', 'Off Duty', 'Suspended') NOT NULL DEFAULT 'Available',
      INDEX idx_drivers_status (status),
      INDEX idx_drivers_license_expiry (license_expiry_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS trips (
      id INT AUTO_INCREMENT PRIMARY KEY,
      source VARCHAR(120) NOT NULL,
      destination VARCHAR(120) NOT NULL,
      vehicle_id INT NOT NULL,
      driver_id INT NOT NULL,
      cargo_weight DOUBLE NOT NULL,
      planned_distance DOUBLE NOT NULL,
      revenue DOUBLE NOT NULL DEFAULT 0,
      status ENUM('Draft', 'Dispatched', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Draft',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME NULL,
      INDEX idx_trips_status (status),
      INDEX idx_trips_vehicle_status (vehicle_id, status),
      INDEX idx_trips_driver_status (driver_id, status),
      CONSTRAINT fk_trips_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE RESTRICT,
      CONSTRAINT fk_trips_driver FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS maintenance_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id INT NOT NULL,
      description VARCHAR(255) NOT NULL,
      status ENUM('Active', 'Closed') NOT NULL DEFAULT 'Active',
      cost DOUBLE NOT NULL DEFAULT 0,
      start_date VARCHAR(10) NOT NULL,
      end_date VARCHAR(10) NULL,
      notes TEXT NULL,
      INDEX idx_maint_vehicle_status (vehicle_id, status),
      CONSTRAINT fk_maint_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS fuel_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id INT NOT NULL,
      trip_id INT NULL,
      liters DOUBLE NOT NULL,
      cost DOUBLE NOT NULL,
      date VARCHAR(10) NOT NULL,
      INDEX idx_fuel_vehicle_date (vehicle_id, date),
      INDEX idx_fuel_trip (trip_id),
      CONSTRAINT fk_fuel_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE,
      CONSTRAINT fk_fuel_trip FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    CREATE TABLE IF NOT EXISTS expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id INT NOT NULL,
      type ENUM('Tolls', 'Maintenance', 'Insurance', 'Other') NOT NULL,
      cost DOUBLE NOT NULL,
      date VARCHAR(10) NOT NULL,
      description TEXT NULL,
      INDEX idx_expenses_vehicle_date (vehicle_id, date),
      CONSTRAINT fk_expenses_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
}

async function seedInitialData(db) {
  const userCount = await db.get('SELECT COUNT(*) as count FROM users');
  if (Number(userCount.count) === 0) {
    console.log('Seeding initial users...');
    const roles = [
      { name: 'Alice Smith', email: 'manager@transitops.com', role: 'Fleet Manager', pass: 'manager123' },
      { name: 'Alex Driver', email: 'driver@transitops.com', role: 'Driver', pass: 'driver123' },
      { name: 'Sarah Connor', email: 'safety@transitops.com', role: 'Safety Officer', pass: 'safety123' },
      { name: 'Frank Miller', email: 'finance@transitops.com', role: 'Financial Analyst', pass: 'finance123' }
    ];

    for (const r of roles) {
      const hash = bcrypt.hashSync(r.pass, 10);
      await db.run(
        'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
        [r.name, r.email, hash, r.role]
      );
    }
  }

  const vehicleCount = await db.get('SELECT COUNT(*) as count FROM vehicles');
  if (Number(vehicleCount.count) === 0) {
    console.log('Seeding initial vehicles...');
    await db.run(`INSERT INTO vehicles (registration_number, name_model, type, max_load_capacity, odometer, acquisition_cost, region, status) VALUES 
      ('MH-12-AB-5005', 'Van-05', 'Van', 500, 12000, 15000, 'West', 'Available'),
      ('MH-12-CD-8008', 'Truck-01', 'Truck', 5000, 45000, 55000, 'North', 'Available'),
      ('MH-12-EF-3003', 'Sedan-03', 'Sedan', 350, 8000, 22000, 'South', 'In Shop'),
      ('MH-12-GH-9009', 'Heavy-Truck-X', 'Truck', 10000, 125000, 85000, 'East', 'Retired')
    `);
  }

  const driverCount = await db.get('SELECT COUNT(*) as count FROM drivers');
  if (Number(driverCount.count) === 0) {
    console.log('Seeding initial drivers...');
    await db.run(`INSERT INTO drivers (name, license_number, license_category, license_expiry_date, contact_number, safety_score, status) VALUES 
      ('Alex', 'LIC-12345', 'Heavy Vehicle', '2028-06-30', '+91 9876543210', 95, 'Available'),
      ('John', 'LIC-67890', 'Light Vehicle', '2027-12-15', '+91 9876543211', 88, 'Available'),
      ('Sam', 'LIC-11111', 'Light Vehicle', '2025-03-01', '+91 9876543212', 45, 'Suspended'),
      ('David (Expired)', 'LIC-22222', 'Heavy Vehicle', '2026-01-01', '+91 9876543213', 90, 'Available')
    `);
  }

  const maintCount = await db.get('SELECT COUNT(*) as count FROM maintenance_logs');
  if (Number(maintCount.count) === 0) {
    console.log('Seeding maintenance logs...');
    await db.run(`INSERT INTO maintenance_logs (vehicle_id, description, status, cost, start_date, end_date, notes) VALUES 
      (3, 'Engine Oil and Filter Change', 'Active', 150, '2026-07-10', NULL, 'Needs primary gasket replacement check.'),
      (1, 'Brake pad replacement', 'Closed', 320, '2026-05-12', '2026-05-13', 'Brake pads replaced successfully')
    `);
    await db.run(`INSERT INTO expenses (vehicle_id, type, cost, date, description) VALUES 
      (1, 'Maintenance', 320, '2026-05-13', 'Brake pad replacement service cost')
    `);
  }

  const tripCount = await db.get('SELECT COUNT(*) as count FROM trips');
  if (Number(tripCount.count) === 0) {
    console.log('Seeding trips & expenses...');
    await db.run(`INSERT INTO trips (source, destination, vehicle_id, driver_id, cargo_weight, planned_distance, revenue, status, created_at, completed_at) VALUES 
      ('Mumbai', 'Pune', 1, 1, 400, 150, 800, 'Completed', '2026-07-01 08:00:00', '2026-07-01 12:30:00')
    `);
    await db.run(`INSERT INTO fuel_logs (vehicle_id, trip_id, liters, cost, date) VALUES 
      (1, 1, 15, 75, '2026-07-01')
    `);
    await db.run(`INSERT INTO expenses (vehicle_id, type, cost, date, description) VALUES 
      (1, 'Tolls', 40, '2026-07-01', 'Expressway Toll tax')
    `);
    await db.run(`INSERT INTO trips (source, destination, vehicle_id, driver_id, cargo_weight, planned_distance, revenue, status) VALUES 
      ('Delhi', 'Jaipur', 2, 2, 4500, 270, 2500, 'Draft')
    `);
  }
}

async function initDb() {
  const db = await getDb();
  if (getDbDialect() === 'mysql') {
    await initMysqlSchema(db);
  } else {
    await initSqliteSchema(db);
  }
  await seedInitialData(db);
  console.log(`Database initialized successfully (${getDbDialect()}).`);
}

module.exports = {
  getDb,
  withTransaction,
  getDbDialect,
  closeDb,
  initDb
};
