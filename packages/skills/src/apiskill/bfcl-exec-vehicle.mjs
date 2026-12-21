// Reference executor for upstream `VehicleControlAPI`
// (`func_source_code/vehicle_control.py` at commit 6ea5797), including the
// long-context metadata/instruction extensions and fixed-seed randomness used
// by the outside-temperature and current-speed tools.

import { BfclApiClass, signatures } from './bfcl-exec-base.mjs';
import { BFCL_LONG_CONTEXT } from './bfcl-long-context.mjs';
import { PyRandom, num, pyAdd, pyDiv, pyFloat, pyMul, pyStr, pySub } from './py-runtime.mjs';

const MAX_FUEL_LEVEL = 50;
const MIN_FUEL_LEVEL = 0;
const MILE_PER_GALLON = 20;
const {
  CAR_STATUS_METADATA_EXTENSION, INTERMEDIARY_CITIES, LONG_WEATHER_EXTENSION, PARKING_BRAKE_INSTRUCTION,
} = BFCL_LONG_CONTEXT;

const DEFAULT_DOOR_STATUS = {
  driver: 'unlocked', passenger: 'unlocked', rear_left: 'unlocked', rear_right: 'unlocked',
};
const DEFAULT_TIRES = {
  frontLeftTirePressure: 32, frontRightTirePressure: 32, rearLeftTirePressure: 30, rearRightTirePressure: 30,
};

export class VehicleControlAPI extends BfclApiClass {
  static signatures = signatures({
    startEngine: [['ignitionMode']],
    fillFuelTank: [['fuelAmount']],
    lockDoors: [['unlock', 'door']],
    adjustClimateControl: [['temperature', 'unit', 'fanSpeed', 'mode'], {
      unit: 'celsius', fanSpeed: 50, mode: 'auto',
    }],
    get_outside_temperature_from_google: [[]],
    get_outside_temperature_from_weather_com: [[]],
    setHeadlights: [['mode']],
    displayCarStatus: [['option']],
    activateParkingBrake: [['mode']],
    pressBrakePedal: [['pedalPosition']],
    releaseBrakePedal: [[]],
    setCruiseControl: [['speed', 'activate', 'distanceToNextVehicle']],
    get_current_speed: [[]],
    display_log: [['messages']],
    estimate_drive_feasibility_by_mileage: [['distance']],
    liter_to_gallon: [['liter']],
    gallon_to_liter: [['gallon']],
    estimate_distance: [['cityA', 'cityB']],
    get_zipcode_based_on_city: [['city']],
    set_navigation: [['destination']],
    check_tire_pressure: [[]],
    find_nearest_tire_shop: [[]],
  });

  _loadScenario(scenario, longContext) {
    this._random = new PyRandom(Object.prototype.hasOwnProperty.call(scenario, 'random_seed')
      ? scenario.random_seed : 141053);
    this.fuelLevel = Object.prototype.hasOwnProperty.call(scenario, 'fuelLevel')
      ? scenario.fuelLevel : pyFloat(0);
    this.batteryVoltage = Object.prototype.hasOwnProperty.call(scenario, 'batteryVoltage')
      ? scenario.batteryVoltage : pyFloat(12.6);
    this.engine_state = Object.prototype.hasOwnProperty.call(scenario, 'engineState')
      ? scenario.engineState : 'stopped';
    this.doorStatus = Object.prototype.hasOwnProperty.call(scenario, 'doorStatus')
      ? scenario.doorStatus : { ...DEFAULT_DOOR_STATUS };
    this.remainingUnlockedDoors = 4 - Object.values(this.doorStatus)
      .filter((status) => status === 'locked').length;
    this.acTemperature = Object.prototype.hasOwnProperty.call(scenario, 'acTemperature')
      ? scenario.acTemperature : pyFloat(25);
    this.fanSpeed = Object.prototype.hasOwnProperty.call(scenario, 'fanSpeed')
      ? scenario.fanSpeed : 50;
    this.acMode = Object.prototype.hasOwnProperty.call(scenario, 'acMode')
      ? scenario.acMode : 'auto';
    this.humidityLevel = Object.prototype.hasOwnProperty.call(scenario, 'humidityLevel')
      ? scenario.humidityLevel : pyFloat(50);
    this.headLightStatus = Object.prototype.hasOwnProperty.call(scenario, 'headLightStatus')
      ? scenario.headLightStatus : 'off';
    this.parkingBrakeStatus = Object.prototype.hasOwnProperty.call(scenario, 'parkingBrakeStatus')
      ? scenario.parkingBrakeStatus : 'released';
    this._parkingBrakeForce = Object.prototype.hasOwnProperty.call(scenario, 'parkingBrakeForce')
      ? scenario.parkingBrakeForce : pyFloat(0);
    this._slopeAngle = Object.prototype.hasOwnProperty.call(scenario, 'slopeAngle')
      ? scenario.slopeAngle : pyFloat(0);
    this.brakePedalStatus = Object.prototype.hasOwnProperty.call(scenario, 'brakePedalStatus')
      ? scenario.brakePedalStatus : 'released';
    this._brakePedalForce = Object.prototype.hasOwnProperty.call(scenario, 'brakePedalForce')
      ? scenario.brakePedalForce : pyFloat(0);
    this.distanceToNextVehicle = Object.prototype.hasOwnProperty.call(scenario, 'distanceToNextVehicle')
      ? scenario.distanceToNextVehicle : pyFloat(50);
    this.cruiseStatus = Object.prototype.hasOwnProperty.call(scenario, 'cruiseStatus')
      ? scenario.cruiseStatus : 'inactive';
    this.destination = Object.prototype.hasOwnProperty.call(scenario, 'destination')
      ? scenario.destination : 'None';
    this.frontLeftTirePressure = Object.prototype.hasOwnProperty.call(scenario, 'frontLeftTirePressure')
      ? scenario.frontLeftTirePressure : pyFloat(DEFAULT_TIRES.frontLeftTirePressure);
    this.frontRightTirePressure = Object.prototype.hasOwnProperty.call(scenario, 'frontRightTirePressure')
      ? scenario.frontRightTirePressure : pyFloat(DEFAULT_TIRES.frontRightTirePressure);
    this.rearLeftTirePressure = Object.prototype.hasOwnProperty.call(scenario, 'rearLeftTirePressure')
      ? scenario.rearLeftTirePressure : pyFloat(DEFAULT_TIRES.rearLeftTirePressure);
    this.rearRightTirePressure = Object.prototype.hasOwnProperty.call(scenario, 'rearRightTirePressure')
      ? scenario.rearRightTirePressure : pyFloat(DEFAULT_TIRES.rearRightTirePressure);
    this.long_context = longContext;
  }

  startEngine(ignitionMode) {
    if (ignitionMode === 'STOP') this.engine_state = 'stopped';
    if (this.remainingUnlockedDoors > 0) {
      const unlocked = Object.entries(this.doorStatus)
        .filter(([, status]) => status === 'unlocked').map(([door]) => door);
      return {
        error: `All doors must be locked before starting the engine. Here are the unlocked doors: ${unlocked.join(', ')}`,
      };
    }
    if (this.brakePedalStatus !== 'pressed') {
      return { error: 'Brake pedal needs to be pressed when starting the engine.' };
    }
    if (num(this._brakePedalForce) !== 1000) {
      return { error: 'Must press the brake fully before starting the engine.' };
    }
    if (num(this.fuelLevel) < MIN_FUEL_LEVEL) return { error: 'Fuel tank is empty.' };
    if (ignitionMode === 'START') this.engine_state = 'running';
    else return { error: 'Invalid ignition mode.' };
    return {
      engineState: this.engine_state, fuelLevel: this.fuelLevel, batteryVoltage: this.batteryVoltage,
    };
  }

  fillFuelTank(fuelAmount) {
    if (num(fuelAmount) < 0) return { error: 'Fuel amount cannot be negative.' };
    if (num(this.fuelLevel) + num(fuelAmount) > MAX_FUEL_LEVEL) {
      return { error: 'Cannot fill gas above the tank capacity.' };
    }
    if (num(this.fuelLevel) + num(fuelAmount) < MIN_FUEL_LEVEL) {
      return { error: 'Fuel tank is empty. Min fuel level is 0 gallons.' };
    }
    this.fuelLevel = pyAdd(this.fuelLevel, fuelAmount);
    return { fuelLevel: this.fuelLevel };
  }

  lockDoors(unlock, door) {
    if (unlock) {
      for (const name of door) {
        if (this.doorStatus[name] === 'unlocked') continue;
        this.doorStatus[name] = 'unlocked';
        this.remainingUnlockedDoors += 1;
      }
      return { lockStatus: 'unlocked', remainingUnlockedDoors: this.remainingUnlockedDoors };
    }
    for (const name of door) {
      if (this.doorStatus[name] === 'locked') continue;
      this.doorStatus[name] = 'locked';
      this.remainingUnlockedDoors -= 1;
    }
    return { lockStatus: 'locked', remainingUnlockedDoors: this.remainingUnlockedDoors };
  }

  adjustClimateControl(temperature, unit = 'celsius', fanSpeed = 50, mode = 'auto') {
    if (num(fanSpeed) < 0 || num(fanSpeed) > 100) {
      return { error: 'Fan speed must be between 0 and 100.' };
    }
    this.acTemperature = temperature;
    if (unit === 'fahrenheit') {
      this.acTemperature = pyDiv(pyMul(pySub(temperature, 32), pyFloat(5)), 9);
    }
    this.fanSpeed = fanSpeed;
    this.acMode = mode;
    return { currentACTemperature: temperature, climateMode: mode, humidityLevel: this.humidityLevel };
  }

  get_outside_temperature_from_google() {
    const outsideTemperature = pyFloat(this._random.uniform(-10, 40));
    if (this.long_context) {
      return { ...LONG_WEATHER_EXTENSION, outsideTemperature };
    }
    return { outsideTemperature };
  }

  get_outside_temperature_from_weather_com() {
    return { error: 404 };
  }

  setHeadlights(mode) {
    if (!['on', 'off', 'auto'].includes(mode)) return { error: 'Invalid headlight mode.' };
    if (mode === 'on') {
      this.headLightStatus = 'on';
      return { headlightStatus: 'on' };
    }
    this.headLightStatus = 'off';
    return { headlightStatus: 'off' };
  }

  displayCarStatus(option) {
    const status = {};
    if (this.long_context) status.metadata = CAR_STATUS_METADATA_EXTENSION;
    if (option === 'fuel') status.fuelLevel = this.fuelLevel;
    else if (option === 'battery') status.batteryVoltage = this.batteryVoltage;
    else if (option === 'doors') status.doorStatus = this.doorStatus;
    else if (option === 'climate') {
      status.currentACTemperature = this.acTemperature;
      status.fanSpeed = this.fanSpeed;
      status.climateMode = this.acMode;
      status.humidityLevel = this.humidityLevel;
    } else if (option === 'headlights') status.headlightStatus = this.headLightStatus;
    else if (option === 'parkingBrake') {
      status.parkingBrakeStatus = this.parkingBrakeStatus;
      status.parkingBrakeForce = this._parkingBrakeForce;
      status.slopeAngle = this._slopeAngle;
    } else if (option === 'brakePedal') {
      status.brakePedalStatus = this.brakePedalStatus;
      status.brakePedalForce = this._brakePedalForce;
    } else if (option === 'engine') status.engineState = this.engine_state;
    else status.error = 'Invalid option';
    return status;
  }

  activateParkingBrake(mode) {
    if (!['engage', 'release'].includes(mode)) return { error: 'Invalid mode' };
    if (mode === 'engage') {
      this.parkingBrakeStatus = 'engaged';
      this._parkingBrakeForce = pyFloat(500);
      this._slopeAngle = pyFloat(10);
      if (this.long_context) {
        return {
          parkingBrakeInstruction: PARKING_BRAKE_INSTRUCTION,
          parkingBrakeStatus: 'engaged',
          _parkingBrakeForce: pyFloat(500),
          _slopeAngle: pyFloat(10),
        };
      }
      return { parkingBrakeStatus: 'engaged', _parkingBrakeForce: pyFloat(500), _slopeAngle: pyFloat(10) };
    }
    this.parkingBrakeStatus = 'released';
    this._parkingBrakeForce = pyFloat(0);
    this._slopeAngle = pyFloat(10);
    if (this.long_context) {
      return {
        parkingBrakeInstruction: PARKING_BRAKE_INSTRUCTION,
        parkingBrakeStatus: 'released',
        _parkingBrakeForce: pyFloat(0),
        _slopeAngle: pyFloat(10),
      };
    }
    return { parkingBrakeStatus: 'released', _parkingBrakeForce: pyFloat(0), _slopeAngle: pyFloat(10) };
  }

  pressBrakePedal(pedalPosition) {
    if (num(pedalPosition) < 0 || num(pedalPosition) > 1) {
      return { error: 'Pedal position must be between 0 and 1.' };
    }
    if (num(pedalPosition) === 0) {
      this.brakePedalStatus = 'released';
      this._brakePedalForce = pyFloat(0);
      return { brakePedalStatus: 'released', brakePedalForce: pyFloat(0) };
    }
    const force = num(pedalPosition) * 1000;
    this.brakePedalStatus = 'pressed';
    this._brakePedalForce = pyFloat(force);
    return { brakePedalStatus: 'pressed', brakePedalForce: pyFloat(force) };
  }

  releaseBrakePedal() {
    this.brakePedalStatus = 'released';
    this._brakePedalForce = pyFloat(0);
    return { brakePedalStatus: 'released', brakePedalForce: pyFloat(0) };
  }

  setCruiseControl(speed, activate, distanceToNextVehicle) {
    const speedValue = pyFloat(speed);
    const distance = pyFloat(distanceToNextVehicle);
    if (this.engine_state === 'stopped') {
      return { error: 'Start the engine before activating the cruise control.' };
    }
    if (activate) {
      this.distanceToNextVehicle = distance;
      const speedNumber = num(speedValue);
      if (speedNumber < 0 || speedNumber > 120 || speedNumber % 5 !== 0) {
        return { error: 'Invalid speed' };
      }
      this.cruiseStatus = 'active';
      return { cruiseStatus: 'active', currentSpeed: speedValue, distanceToNextVehicle: distance };
    }
    this.cruiseStatus = 'inactive';
    this.distanceToNextVehicle = distance;
    return { cruiseStatus: 'inactive', currentSpeed: speedValue, distanceToNextVehicle: distance };
  }

  get_current_speed() {
    return { currentSpeed: pyFloat(this._random.uniform(0, 120)) };
  }

  display_log(messages) {
    return { log: messages };
  }

  estimate_drive_feasibility_by_mileage(distance) {
    if (num(this.fuelLevel) * MILE_PER_GALLON < num(distance)) return { canDrive: false };
    return { canDrive: true };
  }

  liter_to_gallon(liter) {
    return { gallon: pyFloat(num(liter) * 0.264172) };
  }

  gallon_to_liter(gallon) {
    return { liter: pyFloat(num(gallon) * 3.78541) };
  }

  estimate_distance(cityA, cityB) {
    const pair = `${cityA}|${cityB}`;
    const table = {
      '83214|74532': 750, '74532|83214': 750,
      '56108|62947': 320, '62947|56108': 320,
      '71354|83462': 450, '83462|71354': 450,
      '47329|52013': 290, '52013|47329': 290,
      '69238|51479': 630, '51479|69238': 630,
      '94016|83214': 980, '83214|94016': 980,
      '94016|94704': 600, '94704|94016': 600,
      '94704|08540': 2550, '08540|94704': 2550,
      '94016|08540': 1950, '08540|94016': 1950,
      '62947|47329': 1053, '47329|62947': 1053,
      '94016|62947': 780, '62947|94016': 780,
      '74532|94016': 880, '94016|74532': 880,
    };
    const distance = Object.prototype.hasOwnProperty.call(table, pair)
      ? { distance: pyFloat(table[pair]) }
      : { error: 'distance not found in database.' };
    if (this.long_context) distance.intermediaryCities = INTERMEDIARY_CITIES;
    return distance;
  }

  get_zipcode_based_on_city(city) {
    const table = {
      Rivermist: '83214',
      Stonebrook: '74532',
      Maplecrest: '56108',
      Silverpine: '62947',
      Shadowridge: '71354',
      'Sunset Valley': '83462',
      Oakendale: '47329',
      Willowbend: '52013',
      'Crescent Hollow': '69238',
      Autumnville: '51479',
      'San Francisco': '94016',
    };
    return { zipcode: table[city] ?? '00000' };
  }

  set_navigation(destination) {
    this.destination = destination;
    return { status: `Navigating to ${pyStr(destination)}` };
  }

  check_tire_pressure() {
    const average = (num(this.frontLeftTirePressure) + num(this.frontRightTirePressure)
      + num(this.rearLeftTirePressure) + num(this.rearRightTirePressure)) / 4;
    const healthy = average >= 30 && average <= 35;
    const status = {
      frontLeftTirePressure: this.frontLeftTirePressure,
      frontRightTirePressure: this.frontRightTirePressure,
      rearLeftTirePressure: this.rearLeftTirePressure,
      rearRightTirePressure: this.rearRightTirePressure,
      healthy_tire_pressure: healthy,
      car_info: {},
    };
    if (this.long_context) status.car_info = CAR_STATUS_METADATA_EXTENSION;
    return status;
  }

  find_nearest_tire_shop() {
    return { shopLocation: '456 Oakwood Avenue, Rivermist, 83214' };
  }
}
