// Airline domain environment for the tau2-bench slice (benchmark side only).
//
// The slice reimplements the 14 airline tools of sierra-research/tau2-bench
// over a deep clone of the pinned `db.json`, with the same lookup folding,
// payment rules, seat accounting and error messages as the upstream Python
// toolkit. It exists so the slice can replay the golden action list into a
// reference database state and compare that state with the state an agent
// conversation produces, without needing Python at scoring time.
//
// The canonical state digest is defined by this harness (sorted-key JSON,
// SHA-256); it is used only to compare two databases that both passed through
// this module, never as a cross-language parity claim.

import { createHash } from 'node:crypto';
import { TAU2_ERRORS, Tau2Error } from './types.js';
import type {
  Tau2Action, Tau2AirlineEnv, Tau2Db, Tau2FlightDate, Tau2Passenger, Tau2PaymentMethod,
  Tau2PaymentRecord, Tau2Reservation, Tau2ReservationFlight, Tau2ToolCallRecord, Tau2ToolOutcome,
  Tau2User,
} from './types.js';

const AIRPORTS: ReadonlyArray<{ readonly iata: string; readonly city: string }> = [
  { iata: 'SFO', city: 'San Francisco' },
  { iata: 'JFK', city: 'New York' },
  { iata: 'LAX', city: 'Los Angeles' },
  { iata: 'ORD', city: 'Chicago' },
  { iata: 'DFW', city: 'Dallas' },
  { iata: 'DEN', city: 'Denver' },
  { iata: 'SEA', city: 'Seattle' },
  { iata: 'ATL', city: 'Atlanta' },
  { iata: 'MIA', city: 'Miami' },
  { iata: 'BOS', city: 'Boston' },
  { iata: 'PHX', city: 'Phoenix' },
  { iata: 'IAH', city: 'Houston' },
  { iata: 'LAS', city: 'Las Vegas' },
  { iata: 'MCO', city: 'Orlando' },
  { iata: 'EWR', city: 'Newark' },
  { iata: 'CLT', city: 'Charlotte' },
  { iata: 'MSP', city: 'Minneapolis' },
  { iata: 'DTW', city: 'Detroit' },
  { iata: 'PHL', city: 'Philadelphia' },
  { iata: 'LGA', city: 'LaGuardia' },
];

const CABINS = ['business', 'economy', 'basic_economy'] as const;
const FLIGHT_TYPES = ['round_trip', 'one_way'] as const;
const INSURANCE = ['yes', 'no'] as const;
const CURRENT_TIME = '2024-05-15T15:00:00';
const NEW_RESERVATION_IDS = ['HATHAT', 'HATHAU', 'HATHAV'];
const NEW_PAYMENT_IDS = [3221322, 3221323, 3221324];
const FEE_BAGGAGE = 50;
const FEE_INSURANCE = 30;
const TRANSFER_MESSAGE = 'Transfer successful';

const foldForMatch = (text: string): string => (
  text.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
    return sorted;
  }
  return value;
}

/** Sorted-key JSON used by the slice state digest. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** SHA-256 over the canonical JSON of a database snapshot. */
export function tau2Digest(db: Tau2Db): string {
  return createHash('sha256').update(canonicalJson(db), 'utf8').digest('hex');
}

function argString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== 'string') throw new Error(`argument ${field} must be a string`);
  return value;
}

function argInteger(args: Record<string, unknown>, field: string): number {
  const value = args[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`argument ${field} must be an integer`);
  }
  return value;
}

function argEnum(args: Record<string, unknown>, field: string, values: readonly string[]): string {
  const value = argString(args, field);
  if (!values.includes(value)) throw new Error(`argument ${field} must be one of ${values.join(', ')}`);
  return value;
}

function argList(args: Record<string, unknown>, field: string): unknown[] {
  const value = args[field];
  if (!Array.isArray(value)) throw new Error(`argument ${field} must be an array`);
  return value;
}

function argRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parsePassenger(value: unknown, label: string): Tau2Passenger {
  const record = argRecord(value, label);
  return {
    first_name: argString(record, 'first_name'),
    last_name: argString(record, 'last_name'),
    dob: argString(record, 'dob'),
  };
}

/**
 * Evaluate an arithmetic expression under the airline `calculate` tool's
 * character rules and return its result as a string (two-decimal rounding,
 * Python-style `.0` for float results).
 */
export function evaluateTau2Expression(expression: string): string {
  if (!/^[0-9+\-*/(). ]+$/.test(expression)) throw new Error('Invalid characters in expression');
  let pos = 0;
  const skip = (): void => {
    while (expression[pos] === ' ') pos += 1;
  };
  function parseExpression(): number {
    let value = parseTerm();
    for (;;) {
      skip();
      const ch = expression[pos];
      if (ch === '+') { pos += 1; value += parseTerm(); } else if (ch === '-') { pos += 1; value -= parseTerm(); } else return value;
    }
  }
  function parseTerm(): number {
    let value = parseFactor();
    for (;;) {
      skip();
      const ch = expression[pos];
      if (ch === '*') { pos += 1; value *= parseFactor(); } else if (ch === '/') {
        pos += 1;
        const divisor = parseFactor();
        if (divisor === 0) throw new Error('Division by zero');
        value /= divisor;
      } else return value;
    }
  }
  function parseFactor(): number {
    skip();
    const ch = expression[pos];
    if (ch === '+') { pos += 1; return parseFactor(); }
    if (ch === '-') { pos += 1; return -parseFactor(); }
    if (ch === '(') {
      pos += 1;
      const value = parseExpression();
      skip();
      if (expression[pos] !== ')') throw new Error('Invalid expression');
      pos += 1;
      return value;
    }
    return parseNumber();
  }
  function parseNumber(): number {
    skip();
    const match = /^[0-9]+(?:\.[0-9]+)?/.exec(expression.slice(pos));
    if (match === null) throw new Error('Invalid expression');
    pos += match[0].length;
    return Number(match[0]);
  }
  const value = parseExpression();
  skip();
  if (pos !== expression.length) throw new Error('Invalid expression');
  const rounded = Math.round(value * 100) / 100;
  const floatMode = expression.includes('.') || expression.includes('/');
  if (floatMode) return Number.isInteger(rounded) ? `${rounded}.0` : String(rounded);
  return String(rounded);
}

interface DirectFlight {
  flight_number: string;
  origin: string;
  destination: string;
  status: 'available';
  scheduled_departure_time_est: string;
  scheduled_arrival_time_est: string;
  available_seats: Record<string, number>;
  prices: Record<string, number>;
  date?: string;
}

/**
 * Build one airline environment over a deep clone of `db`. Each tool call is
 * logged whether it succeeds or fails; a failed call returns the upstream
 * error message as `error` and leaves the database unchanged.
 */
export function createTau2AirlineEnv(db: Tau2Db): Tau2AirlineEnv {
  const state = structuredClone(db) as Tau2Db;
  const log: Tau2ToolCallRecord[] = [];

  function resolveKey(mapping: Record<string, unknown>, key: string): string | null {
    if (Object.prototype.hasOwnProperty.call(mapping, key)) return key;
    const trimmed = key.trim();
    if (Object.prototype.hasOwnProperty.call(mapping, trimmed)) return trimmed;
    const folded = foldForMatch(trimmed);
    const matches = Object.keys(mapping).filter((candidate) => foldForMatch(candidate) === folded);
    return matches.length === 1 ? matches[0]! : null;
  }

  function getUser(userId: string): Tau2User {
    const key = resolveKey(state.users, userId);
    if (key === null) throw new Error(`User ${userId} not found`);
    return state.users[key]!;
  }

  function getReservation(reservationId: string): Tau2Reservation {
    const key = resolveKey(state.reservations, reservationId);
    if (key === null) throw new Error(`Reservation ${reservationId} not found`);
    return state.reservations[key]!;
  }

  function getFlight(flightNumber: string): Tau2Db['flights'][string] {
    const key = resolveKey(state.flights, flightNumber);
    if (key === null) throw new Error(`Flight ${flightNumber} not found`);
    return state.flights[key]!;
  }

  function getFlightInstance(flightNumber: string, date: string): Tau2FlightDate {
    const flight = getFlight(flightNumber);
    const instance = flight.dates[date];
    if (instance === undefined) throw new Error(`Flight ${flightNumber} not found on date ${date}`);
    return instance;
  }

  function searchDirectFlights(
    date: string,
    origin: string | null,
    destination: string | null,
    leaveAfter: string | null,
  ): DirectFlight[] {
    const results: DirectFlight[] = [];
    for (const flight of Object.values(state.flights)) {
      const instance = flight.dates[date];
      if (instance === undefined) continue;
      if (origin !== null && flight.origin !== origin) continue;
      if (destination !== null && flight.destination !== destination) continue;
      if (instance.status !== 'available') continue;
      if (leaveAfter !== null && flight.scheduled_departure_time_est < leaveAfter) continue;
      results.push({
        flight_number: flight.flight_number,
        origin: flight.origin,
        destination: flight.destination,
        status: 'available',
        scheduled_departure_time_est: flight.scheduled_departure_time_est,
        scheduled_arrival_time_est: flight.scheduled_arrival_time_est,
        available_seats: { ...instance.available_seats! },
        prices: { ...instance.prices! },
      });
    }
    return results;
  }

  function newReservationId(): string {
    for (const candidate of NEW_RESERVATION_IDS) {
      if (!Object.prototype.hasOwnProperty.call(state.reservations, candidate)) return candidate;
    }
    throw new Error('Too many reservations');
  }

  function paymentForUpdate(user: Tau2User, paymentId: string, totalPrice: number): Tau2PaymentRecord | null {
    const method = user.payment_methods[paymentId];
    if (method === undefined) throw new Error('Payment method not found');
    if (method.source === 'certificate') throw new Error('Certificate cannot be used to update reservation');
    if (method.source === 'gift_card' && method.amount! < totalPrice) {
      throw new Error('Gift card balance is not enough');
    }
    if (method.source === 'gift_card') method.amount = method.amount! - totalPrice;
    return totalPrice !== 0 ? { payment_id: paymentId, amount: totalPrice } : null;
  }

  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    calculate(args) {
      return evaluateTau2Expression(argString(args, 'expression'));
    },
    get_reservation_details(args) {
      return getReservation(argString(args, 'reservation_id'));
    },
    get_user_details(args) {
      return getUser(argString(args, 'user_id'));
    },
    list_all_airports() {
      return AIRPORTS.map((airport) => ({ iata: airport.iata, city: airport.city }));
    },
    search_direct_flight(args) {
      return searchDirectFlights(
        argString(args, 'date'),
        argString(args, 'origin'),
        argString(args, 'destination'),
        null,
      );
    },
    search_onestop_flight(args) {
      const date = argString(args, 'date');
      const origin = argString(args, 'origin');
      const destination = argString(args, 'destination');
      const results: Array<[DirectFlight, DirectFlight]> = [];
      for (const first of searchDirectFlights(date, origin, null, null)) {
        const firstWithDate: DirectFlight = { ...first, date };
        const secondDate = first.scheduled_arrival_time_est.includes('+1')
          ? `2024-05-${Number(date.slice(-2)) + 1}`
          : date;
        for (const second of searchDirectFlights(secondDate, first.destination, destination,
          first.scheduled_arrival_time_est)) {
          results.push([firstWithDate, { ...second, date: secondDate }]);
        }
      }
      return results;
    },
    get_flight_status(args) {
      return getFlightInstance(argString(args, 'flight_number'), argString(args, 'date')).status;
    },
    transfer_to_human_agents(args) {
      argString(args, 'summary');
      return TRANSFER_MESSAGE;
    },
    cancel_reservation(args) {
      const reservation = getReservation(argString(args, 'reservation_id'));
      const refunds = reservation.payment_history.map((payment) => ({
        payment_id: payment.payment_id,
        amount: -payment.amount,
      }));
      reservation.payment_history.push(...refunds);
      reservation.status = 'cancelled';
      return reservation;
    },
    send_certificate(args) {
      const userId = argString(args, 'user_id');
      const amount = argInteger(args, 'amount');
      const user = getUser(userId);
      for (const id of NEW_PAYMENT_IDS) {
        const paymentId = `certificate_${id}`;
        if (!Object.prototype.hasOwnProperty.call(user.payment_methods, paymentId)) {
          user.payment_methods[paymentId] = { source: 'certificate', id: paymentId, amount };
          return `Certificate ${paymentId} added to user ${userId} with amount ${amount}.`;
        }
      }
      throw new Error('Too many certificates');
    },
    update_reservation_baggages(args) {
      const reservation = getReservation(argString(args, 'reservation_id'));
      const totalBaggages = argInteger(args, 'total_baggages');
      const nonfreeBaggages = argInteger(args, 'nonfree_baggages');
      const paymentId = argString(args, 'payment_id');
      const user = getUser(reservation.user_id);
      const totalPrice = FEE_BAGGAGE * Math.max(0, nonfreeBaggages - reservation.nonfree_baggages);
      const payment = paymentForUpdate(user, paymentId, totalPrice);
      if (payment !== null) reservation.payment_history.push(payment);
      reservation.total_baggages = totalBaggages;
      reservation.nonfree_baggages = nonfreeBaggages;
      return reservation;
    },
    update_reservation_flights(args) {
      const reservation = getReservation(argString(args, 'reservation_id'));
      const cabin = argEnum(args, 'cabin', CABINS);
      const flights = argList(args, 'flights');
      const paymentId = argString(args, 'payment_id');
      const user = getUser(reservation.user_id);
      let totalPrice = 0;
      const reservationFlights: Tau2ReservationFlight[] = [];
      for (const [index, entry] of flights.entries()) {
        const record = argRecord(entry, `flights[${index}]`);
        const flightNumber = argString(record, 'flight_number');
        const date = argString(record, 'date');
        const flight = getFlight(flightNumber);
        const matching = reservation.flights.find((existing) => (
          existing.flight_number === flightNumber && existing.date === date && cabin === reservation.cabin
        ));
        if (matching !== undefined) {
          totalPrice += matching.price * reservation.passengers.length;
          reservationFlights.push(matching);
          continue;
        }
        const instance = getFlightInstance(flightNumber, date);
        if (instance.status !== 'available') {
          throw new Error(`Flight ${flightNumber} not available on date ${date}`);
        }
        if (instance.available_seats![cabin]! < reservation.passengers.length) {
          throw new Error(`Not enough seats on flight ${flightNumber}`);
        }
        const reservationFlight: Tau2ReservationFlight = {
          flight_number: flightNumber,
          date,
          price: instance.prices![cabin]!,
          origin: flight.origin,
          destination: flight.destination,
        };
        totalPrice += reservationFlight.price * reservation.passengers.length;
        reservationFlights.push(reservationFlight);
      }
      totalPrice -= reservation.flights.reduce((sum, flight) => sum + flight.price, 0)
        * reservation.passengers.length;
      const payment = paymentForUpdate(user, paymentId, totalPrice);
      if (payment !== null) reservation.payment_history.push(payment);
      reservation.flights = reservationFlights;
      (reservation as { cabin: string }).cabin = cabin;
      return reservation;
    },
    update_reservation_passengers(args) {
      const reservation = getReservation(argString(args, 'reservation_id'));
      const rawPassengers = argList(args, 'passengers');
      const passengers = rawPassengers.map((entry, index) => parsePassenger(entry, `passengers[${index}]`));
      if (passengers.length !== reservation.passengers.length) {
        throw new Error('Number of passengers does not match');
      }
      reservation.passengers = structuredClone(passengers);
      return reservation;
    },
    book_reservation(args) {
      const userId = argString(args, 'user_id');
      const origin = argString(args, 'origin');
      const destination = argString(args, 'destination');
      const flightType = argEnum(args, 'flight_type', FLIGHT_TYPES);
      const cabin = argEnum(args, 'cabin', CABINS);
      const rawFlights = argList(args, 'flights');
      const rawPassengers = argList(args, 'passengers');
      const rawPayments = argList(args, 'payment_methods');
      const totalBaggages = argInteger(args, 'total_baggages');
      const nonfreeBaggages = argInteger(args, 'nonfree_baggages');
      const insurance = argEnum(args, 'insurance', INSURANCE);
      const user = getUser(userId);
      const reservationId = newReservationId();
      const passengers = rawPassengers.map((entry, index) => parsePassenger(entry, `passengers[${index}]`));
      const payments: Tau2PaymentRecord[] = rawPayments.map((entry, index) => {
        const record = argRecord(entry, `payment_methods[${index}]`);
        return { payment_id: argString(record, 'payment_id'), amount: argInteger(record, 'amount') };
      });
      const reservation: Tau2Reservation = {
        reservation_id: reservationId,
        user_id: user.user_id,
        origin,
        destination,
        flight_type: flightType,
        cabin,
        flights: [],
        passengers: structuredClone(passengers),
        payment_history: structuredClone(payments),
        created_at: CURRENT_TIME,
        total_baggages: totalBaggages,
        nonfree_baggages: nonfreeBaggages,
        insurance,
      };
      let totalPrice = 0;
      const bookedInstances: Tau2FlightDate[] = [];
      for (const [index, entry] of rawFlights.entries()) {
        const record = argRecord(entry, `flights[${index}]`);
        const flightNumber = argString(record, 'flight_number');
        const date = argString(record, 'date');
        const flight = getFlight(flightNumber);
        const instance = getFlightInstance(flightNumber, date);
        if (instance.status !== 'available') {
          throw new Error(`Flight ${flightNumber} not available on date ${date}`);
        }
        if (instance.available_seats![cabin]! < passengers.length) {
          throw new Error(`Not enough seats on flight ${flightNumber}`);
        }
        const price = instance.prices![cabin]!;
        reservation.flights.push({
          origin: flight.origin,
          destination: flight.destination,
          flight_number: flightNumber,
          date,
          price,
        });
        bookedInstances.push(instance);
        totalPrice += price * passengers.length;
      }
      if (insurance === 'yes') totalPrice += FEE_INSURANCE * passengers.length;
      totalPrice += FEE_BAGGAGE * nonfreeBaggages;
      for (const payment of payments) {
        const method: Tau2PaymentMethod | undefined = user.payment_methods[payment.payment_id];
        if (method === undefined) throw new Error(`Payment method ${payment.payment_id} not found`);
        if ((method.source === 'gift_card' || method.source === 'certificate') && method.amount! < payment.amount) {
          throw new Error(`Not enough balance in payment method ${payment.payment_id}`);
        }
      }
      const totalPayment = payments.reduce((sum, payment) => sum + payment.amount, 0);
      if (totalPayment !== totalPrice) {
        throw new Error(`Payment amount does not add up, total price is ${totalPrice}, but paid ${totalPayment}`);
      }
      for (const payment of payments) {
        const method = user.payment_methods[payment.payment_id]!;
        if (method.source === 'gift_card') method.amount = method.amount! - payment.amount;
        else if (method.source === 'certificate') delete user.payment_methods[payment.payment_id];
      }
      for (const instance of bookedInstances) instance.available_seats![cabin] = instance.available_seats![cabin]! - passengers.length;
      state.reservations[reservationId] = reservation;
      user.reservations.push(reservationId);
      return reservation;
    },
  };

  function call(name: string, args: Readonly<Record<string, unknown>>): Tau2ToolOutcome {
    const handler = handlers[name];
    if (handler === undefined) {
      const error = `unknown tool ${name}`;
      log.push({ name, arguments: {}, ok: false, error });
      return { ok: false, result: null, error };
    }
    let input: Record<string, unknown>;
    try {
      input = argRecord(args, 'arguments');
    } catch (error) {
      const message = (error as Error).message;
      log.push({ name, arguments: {}, ok: false, error: message });
      return { ok: false, result: null, error: message };
    }
    try {
      const result = handler(input);
      log.push({ name, arguments: structuredClone(input), ok: true, error: null });
      return { ok: true, result, error: null };
    } catch (error) {
      const message = (error as Error).message;
      log.push({ name, arguments: structuredClone(input), ok: false, error: message });
      return { ok: false, result: null, error: message };
    }
  }

  return {
    call,
    db: () => state,
    digest: () => tau2Digest(state),
    calls: () => log,
  };
}

/**
 * Replay a golden action list on a fresh environment, mirroring the upstream
 * gold-environment replay (an action that raises is skipped rather than
 * aborting the replay). Returns the environment and the digest of its final
 * state, plus the errors observed during replay.
 */
export function replayTau2Actions(
  db: Tau2Db,
  actions: readonly Tau2Action[],
): { readonly env: Tau2AirlineEnv; readonly digest: string; readonly errors: readonly string[] } {
  const env = createTau2AirlineEnv(db);
  const errors: string[] = [];
  for (const action of actions) {
    const outcome = env.call(action.name, action.arguments);
    if (!outcome.ok) errors.push(`${action.name}: ${outcome.error ?? ''}`);
  }
  return { env, digest: env.digest(), errors };
}

/** Assert helper used by callers that need a coded validation failure. */
export function tau2InputError(message: string, details: Record<string, unknown> = {}): Tau2Error {
  return new Tau2Error(TAU2_ERRORS.INPUT, message, details);
}
