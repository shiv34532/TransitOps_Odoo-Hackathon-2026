const { getDb, withTransaction } = require('../database');

function toSqlDateTime(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function businessError(message, status = 400) {
  const err = new Error(message);
  err.isBusinessError = true;
  err.status = status;
  return err;
}

/**
 * Check whether a vehicle can be assigned to a trip.
 * @param {number} vehicleId
 * @returns {object} vehicle data
 */
async function checkVehicle(vehicleId) {
  const db = await getDb();
  const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [vehicleId]);
  if (!vehicle) {
    throw businessError('Vehicle not found.', 404);
  }
  if (vehicle.status !== 'Available') {
    throw businessError(`Vehicle cannot be assigned. Current status: ${vehicle.status}`, 400);
  }
  return vehicle;
}

/**
 * Check whether a driver can be assigned to a trip.
 * @param {number} driverId
 * @returns {object} driver data
 */
async function checkDriver(driverId) {
  const db = await getDb();
  const driver = await db.get('SELECT * FROM drivers WHERE id = ?', [driverId]);
  if (!driver) {
    throw businessError('Driver not found.', 404);
  }
  if (driver.status !== 'Available') {
    throw businessError(`Driver cannot be assigned. Current status: ${driver.status}`, 400);
  }
  const todayStr = new Date().toISOString().split('T')[0];
  if (driver.license_expiry_date < todayStr) {
    throw businessError("Driver's license has expired.", 400);
  }
  return driver;
}

/**
 * Check cargo capacity of a vehicle.
 * @param {number} cargoWeight
 * @param {number} maxCapacity
 * @returns {boolean}
 */
function checkCapacity(cargoWeight, maxCapacity) {
  if (cargoWeight > maxCapacity) {
    throw businessError(`Cargo weight (${cargoWeight} kg) exceeds vehicle maximum capacity (${maxCapacity} kg).`, 400);
  }
  return true;
}

/**
 * Create a new Draft Trip record.
 */
async function createTrip({ source, destination, vehicleId, driverId, cargoWeight, plannedDistance, revenue }) {
  const db = await getDb();

  const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [vehicleId]);
  if (!vehicle) {
    throw businessError('Invalid Vehicle selected.', 400);
  }
  const driver = await db.get('SELECT * FROM drivers WHERE id = ?', [driverId]);
  if (!driver) {
    throw businessError('Invalid Driver selected.', 400);
  }

  checkCapacity(cargoWeight, vehicle.max_load_capacity);

  const result = await db.run(
    `INSERT INTO trips (source, destination, vehicle_id, driver_id, cargo_weight, planned_distance, revenue, status) 
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Draft')`,
    [source, destination, vehicleId, driverId, cargoWeight, plannedDistance, revenue || 0]
  );

  return result.lastID;
}

/**
 * Dispatch a Draft Trip inside a connection-pinned transaction.
 */
async function dispatchTrip(tripId) {
  const db = await getDb();
  const trip = await db.get('SELECT * FROM trips WHERE id = ?', [tripId]);
  if (!trip) throw businessError('Trip not found', 404);
  if (trip.status !== 'Draft') throw businessError('Only Draft trips can be dispatched.', 400);

  const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [trip.vehicle_id]);
  const driver = await db.get('SELECT * FROM drivers WHERE id = ?', [trip.driver_id]);

  if (!vehicle) throw businessError('Vehicle not found', 404);
  if (!driver) throw businessError('Driver not found', 404);

  if (vehicle.status === 'Retired' || vehicle.status === 'In Shop') {
    throw businessError(`Vehicle is currently ${vehicle.status} and cannot be dispatched.`, 400);
  }
  if (driver.status === 'Suspended') {
    throw businessError('Driver is currently Suspended.', 400);
  }
  const todayStr = new Date().toISOString().split('T')[0];
  if (driver.license_expiry_date < todayStr) {
    throw businessError(`Driver license is expired (Expiry: ${driver.license_expiry_date}).`, 400);
  }
  if (vehicle.status === 'On Trip') {
    throw businessError('Vehicle is already assigned to another active trip.', 400);
  }
  if (driver.status === 'On Trip') {
    throw businessError('Driver is already on another active trip.', 400);
  }

  await withTransaction(async (tx) => {
    await tx.run("UPDATE trips SET status = 'Dispatched' WHERE id = ?", [tripId]);
    await updateVehicleStatus(trip.vehicle_id, 'On Trip', null, tx);
    await updateDriverStatus(trip.driver_id, 'On Trip', tx);
  });
}

/**
 * Complete an active Dispatched Trip inside a connection-pinned transaction.
 */
async function completeTrip(tripId, { finalOdometer, fuelLiters, fuelCost }) {
  const db = await getDb();
  const trip = await db.get('SELECT * FROM trips WHERE id = ?', [tripId]);
  if (!trip) throw businessError('Trip not found', 404);
  if (trip.status !== 'Dispatched') throw businessError('Only Dispatched trips can be completed.', 400);

  const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [trip.vehicle_id]);
  if (!vehicle) throw businessError('Vehicle not found', 404);
  if (finalOdometer < vehicle.odometer) {
    throw businessError(`Final odometer (${finalOdometer} km) cannot be less than initial odometer (${vehicle.odometer} km).`, 400);
  }

  const completedDate = new Date();
  const completedTime = toSqlDateTime(completedDate);
  const completedDay = completedDate.toISOString().split('T')[0];

  await withTransaction(async (tx) => {
    await tx.run("UPDATE trips SET status = 'Completed', completed_at = ? WHERE id = ?", [completedTime, tripId]);
    await updateVehicleStatus(trip.vehicle_id, 'Available', finalOdometer, tx);
    await updateDriverStatus(trip.driver_id, 'Available', tx);

    if (fuelLiters > 0 && fuelCost > 0) {
      await tx.run(
        `INSERT INTO fuel_logs (vehicle_id, trip_id, liters, cost, date) 
         VALUES (?, ?, ?, ?, ?)`,
        [trip.vehicle_id, tripId, fuelLiters, fuelCost, completedDay]
      );
    }
  });
}

/**
 * Cancel a Draft or Dispatched Trip inside a connection-pinned transaction.
 */
async function cancelTrip(tripId) {
  const db = await getDb();
  const trip = await db.get('SELECT * FROM trips WHERE id = ?', [tripId]);
  if (!trip) throw businessError('Trip not found', 404);
  if (trip.status === 'Completed' || trip.status === 'Cancelled') {
    throw businessError(`Cannot cancel a trip that is already ${trip.status}.`, 400);
  }

  await withTransaction(async (tx) => {
    await tx.run("UPDATE trips SET status = 'Cancelled' WHERE id = ?", [tripId]);
    if (trip.status === 'Dispatched') {
      await updateVehicleStatus(trip.vehicle_id, 'Available', null, tx);
      await updateDriverStatus(trip.driver_id, 'Available', tx);
    }
  });
}

/**
 * Update Vehicle Status.
 */
async function updateVehicleStatus(vehicleId, status, odometer = null, executor = null) {
  const db = executor || (await getDb());
  if (odometer !== null && odometer !== undefined) {
    await db.run('UPDATE vehicles SET status = ?, odometer = ? WHERE id = ?', [status, odometer, vehicleId]);
  } else {
    await db.run('UPDATE vehicles SET status = ? WHERE id = ?', [status, vehicleId]);
  }
}

/**
 * Update Driver Status.
 */
async function updateDriverStatus(driverId, status, executor = null) {
  const db = executor || (await getDb());
  await db.run('UPDATE drivers SET status = ? WHERE id = ?', [status, driverId]);
}

module.exports = {
  checkVehicle,
  checkDriver,
  checkCapacity,
  createTrip,
  dispatchTrip,
  completeTrip,
  cancelTrip,
  updateVehicleStatus,
  updateDriverStatus
};
