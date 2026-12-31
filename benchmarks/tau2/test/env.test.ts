import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson, createTau2AirlineEnv, evaluateTau2Expression, replayTau2Actions, tau2Digest,
  tau2InputError,
} from '../dist/index.js';
import type { Tau2Db, Tau2Passenger } from '../dist/index.js';

const passenger = (first: string, last: string, dob: string): Tau2Passenger => ({
  first_name: first,
  last_name: last,
  dob,
});

const makeDb = (): Tau2Db => ({
  flights: {
    F1: {
      origin: 'PHL', destination: 'LGA', flight_number: 'F1',
      scheduled_departure_time_est: '06:00:00', scheduled_arrival_time_est: '07:00:00',
      dates: {
        '2024-05-15': {
          status: 'available',
          available_seats: { business: 5, economy: 5, basic_economy: 5 },
          prices: { business: 100, economy: 50, basic_economy: 30 },
        },
        '2024-05-16': { status: 'landed' },
      },
    },
    F2: {
      origin: 'LGA', destination: 'BOS', flight_number: 'F2',
      scheduled_departure_time_est: '08:00:00', scheduled_arrival_time_est: '09:00:00',
      dates: {
        '2024-05-15': {
          status: 'available',
          available_seats: { business: 2, economy: 1, basic_economy: 0 },
          prices: { business: 80, economy: 40, basic_economy: 20 },
        },
        '2024-05-16': {
          status: 'available',
          available_seats: { business: 2, economy: 5, basic_economy: 0 },
          prices: { business: 80, economy: 40, basic_economy: 20 },
        },
      },
    },
    N1: {
      origin: 'PHL', destination: 'LGA', flight_number: 'N1',
      scheduled_departure_time_est: '22:00:00', scheduled_arrival_time_est: '23:00:00+1',
      dates: {
        '2024-05-15': {
          status: 'available',
          available_seats: { business: 2, economy: 2, basic_economy: 2 },
          prices: { business: 100, economy: 50, basic_economy: 30 },
        },
      },
    },
    N2: {
      origin: 'LGA', destination: 'BOS', flight_number: 'N2',
      scheduled_departure_time_est: '23:30:00', scheduled_arrival_time_est: '00:30:00',
      dates: {
        '2024-05-16': {
          status: 'available',
          available_seats: { business: 2, economy: 2, basic_economy: 2 },
          prices: { business: 80, economy: 40, basic_economy: 20 },
        },
      },
    },
  },
  users: {
    alice_1: {
      user_id: 'alice_1',
      name: { first_name: 'Alice', last_name: 'Smith' },
      address: { address1: '1 Main', city: 'Austin', country: 'USA', state: 'TX', zip: '78701' },
      email: 'alice@example.com',
      dob: '1990-01-01',
      payment_methods: {
        credit_card_1: { source: 'credit_card', id: 'credit_card_1', brand: 'visa', last_four: '1111' },
        gift_card_1: { source: 'gift_card', id: 'gift_card_1', amount: 100 },
        certificate_1: { source: 'certificate', id: 'certificate_1', amount: 50 },
      },
      saved_passengers: [],
      membership: 'gold',
      reservations: ['R1'],
    },
    'josé_2': {
      user_id: 'josé_2',
      name: { first_name: 'José', last_name: 'Diaz' },
      address: { address1: '2 Oak', city: 'Austin', country: 'USA', state: 'TX', zip: '78702' },
      email: 'jose@example.com',
      dob: '1980-02-02',
      payment_methods: {},
      saved_passengers: [],
      membership: 'regular',
      reservations: [],
    },
    Bob: {
      user_id: 'Bob',
      name: { first_name: 'Bob', last_name: 'One' },
      address: { address1: '3 Elm', city: 'Austin', country: 'USA', state: 'TX', zip: '78703' },
      email: 'bob1@example.com',
      dob: '1970-03-03',
      payment_methods: {},
      saved_passengers: [],
      membership: 'silver',
      reservations: [],
    },
    BOB: {
      user_id: 'BOB',
      name: { first_name: 'Bob', last_name: 'Two' },
      address: { address1: '4 Elm', city: 'Austin', country: 'USA', state: 'TX', zip: '78704' },
      email: 'bob2@example.com',
      dob: '1971-04-04',
      payment_methods: {},
      saved_passengers: [],
      membership: 'silver',
      reservations: [],
    },
  },
  reservations: {
    R1: {
      reservation_id: 'R1',
      user_id: 'alice_1',
      origin: 'PHL',
      destination: 'LGA',
      flight_type: 'one_way',
      cabin: 'economy',
      flights: [{ origin: 'PHL', destination: 'LGA', flight_number: 'F1', date: '2024-05-15', price: 50 }],
      passengers: [passenger('Alice', 'Smith', '1990-01-01')],
      payment_history: [{ payment_id: 'credit_card_1', amount: 50 }],
      created_at: '2024-05-01T00:00:00',
      total_baggages: 1,
      nonfree_baggages: 0,
      insurance: 'no',
    },
  },
});

const errorOf = (db: Tau2Db, name: string, args: Record<string, unknown>): string | null => (
  createTau2AirlineEnv(db).call(name, args).error
);

test('canonical digest is key-order independent and changes with state', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  const left = makeDb();
  const right = makeDb();
  assert.equal(tau2Digest(left), tau2Digest(right));
  right.reservations.R1!.total_baggages = 4;
  assert.notEqual(tau2Digest(left), tau2Digest(right));
});

test('unknown tools and malformed arguments fail without touching state', () => {
  const env = createTau2AirlineEnv(makeDb());
  const before = env.digest();
  const unknown = env.call('nope', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown tool nope');
  const malformed = env.call('get_user_details', null as unknown as Record<string, unknown>);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error, 'arguments must be an object');
  const wrongType = env.call('get_user_details', { user_id: 7 });
  assert.equal(wrongType.error, 'argument user_id must be a string');
  assert.equal(env.digest(), before);
  assert.equal(env.calls().length, 3);
  assert.equal(env.calls()[0]!.ok, false);
  assert.deepEqual(env.calls()[2]!.arguments, { user_id: 7 });
});

test('lookups fold case and accents and reject ambiguity', () => {
  const env = createTau2AirlineEnv(makeDb());
  assert.equal((env.call('get_user_details', { user_id: 'alice_1' }).result as { email: string }).email, 'alice@example.com');
  assert.equal((env.call('get_user_details', { user_id: ' alice_1 ' }).result as { user_id: string }).user_id, 'alice_1');
  assert.equal((env.call('get_user_details', { user_id: 'JOSE_2' }).result as { user_id: string }).user_id, 'josé_2');
  assert.equal(env.call('get_user_details', { user_id: 'bob' }).error, 'User bob not found');
  assert.equal(env.call('get_user_details', { user_id: 'nobody' }).error, 'User nobody not found');
  const reservation = env.call('get_reservation_details', { reservation_id: 'r1' }).result as { reservation_id: string };
  assert.equal(reservation.reservation_id, 'R1');
  assert.equal(env.call('get_reservation_details', { reservation_id: 'ZZ' }).error, 'Reservation ZZ not found');
});

test('airports, flight status and direct-flight search mirror the domain', () => {
  const env = createTau2AirlineEnv(makeDb());
  const airports = env.call('list_all_airports', {}).result as Array<{ iata: string; city: string }>;
  assert.equal(airports.length, 20);
  assert.deepEqual(airports[0], { iata: 'SFO', city: 'San Francisco' });
  assert.equal(env.call('get_flight_status', { flight_number: 'F1', date: '2024-05-15' }).result, 'available');
  assert.equal(env.call('get_flight_status', { flight_number: 'F1', date: '2024-05-16' }).result, 'landed');
  assert.equal(env.call('get_flight_status', { flight_number: 'F1', date: '2024-05-17' }).error,
    'Flight F1 not found on date 2024-05-17');
  assert.equal(env.call('get_flight_status', { flight_number: 'ZZ', date: '2024-05-15' }).error, 'Flight ZZ not found');
  const direct = env.call('search_direct_flight', {
    origin: 'PHL', destination: 'LGA', date: '2024-05-15',
  }).result as Array<{ flight_number: string; available_seats: Record<string, number> }>;
  assert.deepEqual(direct.map((flight) => flight.flight_number), ['F1', 'N1']);
  assert.equal(direct[0]!.available_seats.economy, 5);
  assert.deepEqual(env.call('search_direct_flight', {
    origin: 'PHL', destination: 'LGA', date: '2024-05-16',
  }).result, []);
});

test('one-stop search pairs flights and rolls the date over a +1 arrival', () => {
  const env = createTau2AirlineEnv(makeDb());
  const pairs = env.call('search_onestop_flight', {
    origin: 'PHL', destination: 'BOS', date: '2024-05-15',
  }).result as Array<Array<{ flight_number: string; date: string }>>;
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs[0]!.map((flight) => [flight.flight_number, flight.date]), [['F1', '2024-05-15'], ['F2', '2024-05-15']]);
  assert.deepEqual(pairs[1]!.map((flight) => [flight.flight_number, flight.date]), [['N1', '2024-05-15'], ['N2', '2024-05-16']]);
});

test('calculate follows operator precedence, unary signs and the character rule', () => {
  assert.equal(evaluateTau2Expression('2+2'), '4');
  assert.equal(evaluateTau2Expression('4/2'), '2.0');
  assert.equal(evaluateTau2Expression('2+2*2'), '6');
  assert.equal(evaluateTau2Expression('(2+2)*2'), '8');
  assert.equal(evaluateTau2Expression('1.5*2'), '3.0');
  assert.equal(evaluateTau2Expression('-3+5'), '2');
  assert.equal(evaluateTau2Expression('+2'), '2');
  assert.equal(evaluateTau2Expression('7-2-1'), '4');
  assert.equal(evaluateTau2Expression('1 / 8'), '0.13');
  assert.throws(() => evaluateTau2Expression('4/0'), /Division by zero/);
  assert.throws(() => evaluateTau2Expression('abc'), /Invalid characters in expression/);
  assert.throws(() => evaluateTau2Expression('1+'), /Invalid expression/);
  assert.throws(() => evaluateTau2Expression('(1+2'), /Invalid expression/);
  assert.throws(() => evaluateTau2Expression('1 2'), /Invalid expression/);
  assert.equal(errorOf(makeDb(), 'calculate', { expression: 3 }), 'argument expression must be a string');
});

test('cancel_reservation appends refunds and marks the reservation cancelled', () => {
  const env = createTau2AirlineEnv(makeDb());
  const result = env.call('cancel_reservation', { reservation_id: 'R1' });
  assert.equal(result.ok, true);
  const reservation = result.result as { status: string; payment_history: Array<{ payment_id: string; amount: number }> };
  assert.equal(reservation.status, 'cancelled');
  assert.deepEqual(reservation.payment_history, [
    { payment_id: 'credit_card_1', amount: 50 },
    { payment_id: 'credit_card_1', amount: -50 },
  ]);
  assert.equal(env.db().reservations.R1!.status, 'cancelled');
});

test('send_certificate issues up to three certificates then refuses', () => {
  const env = createTau2AirlineEnv(makeDb());
  const first = env.call('send_certificate', { user_id: 'alice_1', amount: 75 });
  assert.equal(first.result, 'Certificate certificate_3221322 added to user alice_1 with amount 75.');
  assert.deepEqual(env.db().users.alice_1!.payment_methods.certificate_3221322, {
    source: 'certificate', id: 'certificate_3221322', amount: 75,
  });
  assert.equal(env.call('send_certificate', { user_id: 'alice_1', amount: 1 }).ok, true);
  assert.equal(env.call('send_certificate', { user_id: 'alice_1', amount: 1 }).ok, true);
  assert.equal(env.call('send_certificate', { user_id: 'alice_1', amount: 1 }).error, 'Too many certificates');
});

test('update_reservation_baggages charges only new non-free bags', () => {
  const env = createTau2AirlineEnv(makeDb());
  const updated = env.call('update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 2, payment_id: 'gift_card_1',
  });
  assert.equal(updated.ok, true);
  const reservation = env.db().reservations.R1!;
  assert.equal(reservation.total_baggages, 3);
  assert.equal(reservation.nonfree_baggages, 2);
  assert.deepEqual(reservation.payment_history.at(-1), { payment_id: 'gift_card_1', amount: 100 });
  assert.equal(env.db().users.alice_1!.payment_methods.gift_card_1!.amount, 0);
  const count = reservation.payment_history.length;
  const free = env.call('update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 2, payment_id: 'credit_card_1',
  });
  assert.equal(free.ok, true);
  assert.equal(reservation.payment_history.length, count);
  assert.equal(errorOf(env.db(), 'update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 3, payment_id: 'gift_card_1',
  }), 'Gift card balance is not enough');
  assert.equal(errorOf(env.db(), 'update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 3, payment_id: 'certificate_1',
  }), 'Certificate cannot be used to update reservation');
  assert.equal(errorOf(env.db(), 'update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 1, payment_id: 'nope',
  }), 'Payment method not found');
  assert.equal(errorOf(env.db(), 'update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 1.5, payment_id: 'credit_card_1',
  }), 'argument nonfree_baggages must be an integer');
  assert.equal(errorOf(env.db(), 'update_reservation_baggages', {
    reservation_id: 'R1', total_baggages: 3, nonfree_baggages: 1, payment_id: 'credit_card_1', extra: 1,
  }), null);
});

test('update_reservation_passengers enforces the passenger count', () => {
  const env = createTau2AirlineEnv(makeDb());
  const replaced = env.call('update_reservation_passengers', {
    reservation_id: 'R1', passengers: [passenger('Bob', 'Jones', '1988-08-08')],
  });
  assert.equal(replaced.ok, true);
  assert.equal(env.db().reservations.R1!.passengers[0]!.last_name, 'Jones');
  assert.equal(errorOf(env.db(), 'update_reservation_passengers', {
    reservation_id: 'R1', passengers: [],
  }), 'Number of passengers does not match');
  assert.equal(errorOf(env.db(), 'update_reservation_passengers', {
    reservation_id: 'R1', passengers: [{ first_name: 'A' }],
  }), 'argument last_name must be a string');
  assert.equal(errorOf(env.db(), 'update_reservation_passengers', {
    reservation_id: 'R1', passengers: ['x'],
  }), 'passengers[0] must be an object');
  assert.equal(errorOf(env.db(), 'update_reservation_passengers', {
    reservation_id: 'R1', passengers: 'x',
  }), 'argument passengers must be an array');
});

test('update_reservation_flights reprices, reuses and rejects unavailable segments', () => {
  const env = createTau2AirlineEnv(makeDb());
  const moved = env.call('update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [{ flight_number: 'F2', date: '2024-05-15' }],
    payment_id: 'credit_card_1',
  });
  assert.equal(moved.ok, true);
  const reservation = env.db().reservations.R1!;
  assert.equal(reservation.flights[0]!.flight_number, 'F2');
  assert.equal(reservation.flights[0]!.price, 40);
  assert.deepEqual(reservation.payment_history.at(-1), { payment_id: 'credit_card_1', amount: -10 });
  const count = reservation.payment_history.length;
  const same = env.call('update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [{ flight_number: 'F2', date: '2024-05-15' }],
    payment_id: 'credit_card_1',
  });
  assert.equal(same.ok, true);
  assert.equal(reservation.payment_history.length, count);
  const upgraded = env.call('update_reservation_flights', {
    reservation_id: 'R1', cabin: 'business', flights: [{ flight_number: 'F2', date: '2024-05-16' }],
    payment_id: 'credit_card_1',
  });
  assert.equal(upgraded.ok, true);
  assert.equal(reservation.cabin, 'business');
  assert.deepEqual(reservation.payment_history.at(-1), { payment_id: 'credit_card_1', amount: 40 });
  assert.equal(errorOf(env.db(), 'update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [{ flight_number: 'F1', date: '2024-05-16' }],
    payment_id: 'credit_card_1',
  }), 'Flight F1 not available on date 2024-05-16');
  assert.equal(errorOf(env.db(), 'update_reservation_flights', {
    reservation_id: 'R1', cabin: 'weird', flights: [], payment_id: 'credit_card_1',
  }), 'argument cabin must be one of business, economy, basic_economy');
  assert.equal(errorOf(env.db(), 'update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [7], payment_id: 'credit_card_1',
  }), 'flights[0] must be an object');
  assert.equal(errorOf(env.db(), 'update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [], payment_id: 5,
  }), 'argument payment_id must be a string');
});

test('update_reservation_flights rejects a segment without enough seats', () => {
  const db = makeDb();
  db.reservations.R1!.passengers.push(passenger('Cara', 'Jones', '1991-02-02'));
  const env = createTau2AirlineEnv(db);
  assert.equal(errorOf(env.db(), 'update_reservation_flights', {
    reservation_id: 'R1', cabin: 'economy', flights: [{ flight_number: 'F2', date: '2024-05-15' }],
    payment_id: 'credit_card_1',
  }), 'Not enough seats on flight F2');
});

test('book_reservation prices, charges, seats and files the reservation', () => {
  const env = createTau2AirlineEnv(makeDb());
  const booked = env.call('book_reservation', {
    user_id: 'alice_1', origin: 'PHL', destination: 'LGA', flight_type: 'one_way', cabin: 'economy',
    flights: [{ flight_number: 'F1', date: '2024-05-15' }],
    passengers: [passenger('Alice', 'Smith', '1990-01-01')],
    payment_methods: [{ payment_id: 'credit_card_1', amount: 50 }],
    total_baggages: 1, nonfree_baggages: 0, insurance: 'no',
  });
  assert.equal(booked.ok, true);
  const reservation = booked.result as {
    reservation_id: string; user_id: string; created_at: string; payment_history: unknown[];
  };
  assert.equal(reservation.reservation_id, 'HATHAT');
  assert.equal(reservation.user_id, 'alice_1');
  assert.equal(reservation.created_at, '2024-05-15T15:00:00');
  assert.deepEqual(reservation.payment_history, [{ payment_id: 'credit_card_1', amount: 50 }]);
  assert.equal(env.db().users.alice_1!.reservations.at(-1), 'HATHAT');
  assert.equal(env.db().flights.F1!.dates['2024-05-15']!.available_seats!.economy, 4);
  const second = env.call('book_reservation', {
    user_id: 'alice_1', origin: 'PHL', destination: 'LGA', flight_type: 'round_trip', cabin: 'economy',
    flights: [{ flight_number: 'F1', date: '2024-05-15' }],
    passengers: [
      passenger('Alice', 'Smith', '1990-01-01'),
      passenger('Cara', 'Jones', '1991-02-02'),
    ],
    payment_methods: [
      { payment_id: 'gift_card_1', amount: 100 },
      { payment_id: 'credit_card_1', amount: 110 },
    ],
    total_baggages: 2, nonfree_baggages: 1, insurance: 'yes',
  });
  assert.equal(second.ok, true);
  assert.equal((second.result as { reservation_id: string }).reservation_id, 'HATHAU');
  assert.deepEqual((second.result as { payment_history: unknown[] }).payment_history, [
    { payment_id: 'gift_card_1', amount: 100 },
    { payment_id: 'credit_card_1', amount: 110 },
  ]);
  assert.equal(env.db().users.alice_1!.payment_methods.gift_card_1!.amount, 0);
  const third = env.call('book_reservation', {
    user_id: 'alice_1', origin: 'PHL', destination: 'LGA', flight_type: 'one_way', cabin: 'economy',
    flights: [{ flight_number: 'F1', date: '2024-05-15' }],
    passengers: [passenger('Alice', 'Smith', '1990-01-01')],
    payment_methods: [{ payment_id: 'certificate_1', amount: 50 }],
    total_baggages: 1, nonfree_baggages: 0, insurance: 'no',
  });
  assert.equal(third.ok, true);
  assert.equal((third.result as { reservation_id: string }).reservation_id, 'HATHAV');
  assert.equal(env.db().users.alice_1!.payment_methods.certificate_1, undefined);
  assert.equal(errorOf(env.db(), 'book_reservation', {
    user_id: 'alice_1', origin: 'PHL', destination: 'LGA', flight_type: 'one_way', cabin: 'economy',
    flights: [{ flight_number: 'F1', date: '2024-05-15' }],
    passengers: [passenger('Alice', 'Smith', '1990-01-01')],
    payment_methods: [{ payment_id: 'credit_card_1', amount: 50 }],
    total_baggages: 1, nonfree_baggages: 0, insurance: 'no',
  }), 'Too many reservations');
});

test('book_reservation rejects policy, seat, payment and argument violations', () => {
  const env = createTau2AirlineEnv(makeDb());
  const before = env.digest();
  const base = {
    user_id: 'alice_1', origin: 'PHL', destination: 'LGA', flight_type: 'one_way', cabin: 'economy',
    flights: [{ flight_number: 'F1', date: '2024-05-15' }],
    passengers: [passenger('Alice', 'Smith', '1990-01-01')],
    payment_methods: [{ payment_id: 'credit_card_1', amount: 50 }],
    total_baggages: 1, nonfree_baggages: 0, insurance: 'no',
  };
  const withArgs = (overrides: Record<string, unknown>): string | null => errorOf(env.db(), 'book_reservation', { ...base, ...overrides });
  assert.equal(withArgs({ flights: [{ flight_number: 'F1', date: '2024-05-16' }] }), 'Flight F1 not available on date 2024-05-16');
  assert.equal(withArgs({
    flights: [{ flight_number: 'F2', date: '2024-05-15' }],
    passengers: [passenger('A', 'B', '1980-01-01'), passenger('C', 'D', '1981-01-01')],
    payment_methods: [{ payment_id: 'credit_card_1', amount: 80 }],
  }), 'Not enough seats on flight F2');
  assert.equal(withArgs({ payment_methods: [{ payment_id: 'nope', amount: 50 }] }), 'Payment method nope not found');
  assert.equal(withArgs({
    payment_methods: [{ payment_id: 'gift_card_1', amount: 250 }],
  }), 'Not enough balance in payment method gift_card_1');
  assert.equal(withArgs({ payment_methods: [{ payment_id: 'credit_card_1', amount: 40 }] }),
    'Payment amount does not add up, total price is 50, but paid 40');
  assert.equal(withArgs({ flight_type: 'multi_city' }), 'argument flight_type must be one of round_trip, one_way');
  assert.equal(withArgs({ cabin: 'first' }), 'argument cabin must be one of business, economy, basic_economy');
  assert.equal(withArgs({ insurance: 'maybe' }), 'argument insurance must be one of yes, no');
  assert.equal(withArgs({ total_baggages: '1' }), 'argument total_baggages must be an integer');
  assert.equal(withArgs({ flights: 'F1' }), 'argument flights must be an array');
  assert.equal(withArgs({ flights: [1] }), 'flights[0] must be an object');
  assert.equal(withArgs({ passengers: [{}] }), 'argument first_name must be a string');
  assert.equal(withArgs({ payment_methods: [{}] }), 'argument payment_id must be a string');
  assert.equal(withArgs({ payment_methods: [{ payment_id: 'credit_card_1', amount: '50' }] }),
    'argument amount must be an integer');
  assert.equal(withArgs({ user_id: 5 }), 'argument user_id must be a string');
  assert.equal(env.digest(), before);
});

test('replayTau2Actions reports per-action failures and returns the replayed digest', () => {
  const db = makeDb();
  const env = createTau2AirlineEnv(db);
  env.call('cancel_reservation', { reservation_id: 'R1' });
  const ok = replayTau2Actions(db, [{
    name: 'cancel_reservation', arguments: { reservation_id: 'R1' }, compareArgs: null,
  }]);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.digest, env.digest());
  const failed = replayTau2Actions(db, [
    { name: 'cancel_reservation', arguments: { reservation_id: 'ZZ' }, compareArgs: null },
  ]);
  assert.equal(failed.errors.length, 1);
  assert.match(failed.errors[0]!, /^cancel_reservation: Reservation ZZ not found$/);
  assert.equal(failed.digest, tau2Digest(db));
});

test('tau2InputError carries the input code', () => {
  const error = tau2InputError('bad input', { field: 'x' });
  assert.equal(error.code, 'E_TAU2_INPUT');
  assert.equal(error.message, 'bad input');
  assert.deepEqual(error.details, { field: 'x' });
});
