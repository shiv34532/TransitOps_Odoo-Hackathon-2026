-- TransitOps Isolated MySQL Schema
-- Separate database: transitops_db
-- Separate authentication tables (users, sessions) and application domain tables

CREATE DATABASE IF NOT EXISTS transitops_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE transitops_db;

-- ---------------- AUTHENTICATION & SESSION TABLES ----------------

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

-- ---------------- APPLICATION DOMAIN TABLES ----------------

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
