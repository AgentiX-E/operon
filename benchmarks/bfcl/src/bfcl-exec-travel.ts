// Reference executor for upstream `TravelAPI`
// (`func_source_code/travel_booking.py` at commit 6ea5797), including the
// long-context card/booking extensions, the complete base fare table from the
// pinned upstream literal and fixed-seed id generation.

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { BFCL_BASE_COSTS, BFCL_LONG_CONTEXT } from './bfcl-long-context.js';
import { PyFloat, PyRandom, num, pyAdd, pyFloat, pyRound, pyStr, pySub } from './py-runtime.js';

const BASE_COSTS = BFCL_BASE_COSTS as Record<string, number>;
const { BOOKING_RECORD_EXTENSION, CREDIT_CARD_EXTENSION } = BFCL_LONG_CONTEXT;

type Numeric = number | PyFloat;
type CreditCard = Record<string, unknown>;

interface BookingRecord {
  card_id: string;
  travel_date: string;
  travel_from: string;
  travel_to: string;
  travel_class: string;
  travel_cost: unknown;
  transaction_id: string;
  [key: string]: unknown;
}

const BOOKING_RECORD_EXTENSION_MAP = BOOKING_RECORD_EXTENSION as Record<string, BookingRecord>;
const CREDIT_CARD_EXTENSION_MAP = CREDIT_CARD_EXTENSION as Map<string, CreditCard>;

const AIRPORTS: string[] = [
  'RMS', 'SBK', 'MPC', 'SVP', 'SHD', 'CDG', 'LHR', 'SSV', 'OKD', 'WLB', 'PEK', 'HND', 'HKG', 'CIA',
  'CRH', 'ATV', 'PHV', 'GFD', 'SFO', 'LAX', 'JFK', 'ORD', 'BOS',
];
const AIRPORT_BY_CITY: Record<string, string> = {
  Rivermist: 'RMS', Stonebrook: 'SBK', Maplecrest: 'MPC', Silverpine: 'SVP', Shadowridge: 'SHD',
  London: 'LHR', Paris: 'CDG', 'Sunset Valley': 'SSV', Oakendale: 'OKD', Willowbend: 'WLB',
  'Crescent Hollow': 'CRH', Autumnville: 'ATV', Pinehaven: 'PHV', Greenfield: 'GFD',
  'San Francisco': 'SFO', 'Los Angeles': 'LAX', 'New York': 'JFK', Chicago: 'ORD', Boston: 'BOS',
  Beijing: 'PEK', 'Hong Kong': 'HKG', Rome: 'CIA', Tokyo: 'HND',
};
const EXCHANGE_RATES: Array<[string, string, number]> = [
  ['USD', 'RMB', 7], ['USD', 'EUR', 0.8], ['USD', 'JPY', 110], ['USD', 'GBP', 0.7],
  ['USD', 'CAD', 1.3], ['USD', 'AUD', 1.4], ['USD', 'INR', 70], ['USD', 'RUB', 60],
  ['USD', 'BRL', 3.8], ['USD', 'MXN', 20],
];

function parseDateOnly(text: unknown): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text));
  if (match === null) throw new Error(`time data '${text}' does not match format '%Y-%m-%d'`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error('day is out of range for month');
  }
  return date;
}

export class TravelAPI extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    authenticate_travel: [['client_id', 'client_secret', 'refresh_token', 'grant_type', 'user_first_name', 'user_last_name']],
    travel_get_login_status: [[]],
    get_budget_fiscal_year: [['lastModifiedAfter', 'includeRemoved'], { lastModifiedAfter: null, includeRemoved: null }],
    register_credit_card: [['access_token', 'card_number', 'expiration_date', 'cardholder_name', 'card_verification_number']],
    get_flight_cost: [['travel_from', 'travel_to', 'travel_date', 'travel_class']],
    get_credit_card_balance: [['access_token', 'card_id']],
    book_flight: [['access_token', 'card_id', 'travel_date', 'travel_from', 'travel_to', 'travel_class']],
    retrieve_invoice: [['access_token', 'booking_id', 'insurance_id'], { booking_id: null, insurance_id: null }],
    get_booking_history: [['access_token']],
    list_all_airports: [[]],
    cancel_booking: [['access_token', 'booking_id']],
    compute_exchange_rate: [['base_currency', 'target_currency', 'value']],
    verify_traveler_information: [['first_name', 'last_name', 'date_of_birth', 'passport_number']],
    set_budget_limit: [['access_token', 'budget_limit']],
    get_nearest_airport_by_city: [['location']],
    purchase_insurance: [['access_token', 'insurance_type', 'booking_id', 'insurance_cost', 'card_id']],
    contact_customer_support: [['booking_id', 'message']],
    get_all_credit_cards: [[]],
  });

  _random!: PyRandom;
  credit_card_list!: Map<string, CreditCard>;
  booking_record!: Map<string, BookingRecord>;
  access_token!: string | null;
  token_type!: string | null;
  token_expires_in!: number | null;
  token_scope!: string | null;
  user_first_name!: string | null;
  user_last_name!: string | null;
  budget_limit!: Numeric | null;
  long_context!: boolean;
  _flight_cost_lookup!: Record<string, { cost: PyFloat }>;

  _loadScenario(scenario: Record<string, unknown>, longContext: boolean): void {
    this._random = new PyRandom((Object.prototype.hasOwnProperty.call(scenario, 'random_seed')
      ? scenario.random_seed : 141053) as number);
    const creditCardList = (Object.prototype.hasOwnProperty.call(scenario, 'credit_card_list')
      ? scenario.credit_card_list : {}) as Record<string, CreditCard>;
    this.credit_card_list = new Map(Object.entries(creditCardList));
    const bookingRecord = (Object.prototype.hasOwnProperty.call(scenario, 'booking_record')
      ? scenario.booking_record : {}) as Record<string, BookingRecord>;
    this.booking_record = new Map(Object.entries(bookingRecord));
    this.access_token = (Object.prototype.hasOwnProperty.call(scenario, 'access_token')
      ? scenario.access_token : null) as string | null;
    this.token_type = (Object.prototype.hasOwnProperty.call(scenario, 'token_type')
      ? scenario.token_type : null) as string | null;
    this.token_expires_in = (Object.prototype.hasOwnProperty.call(scenario, 'token_expires_in')
      ? scenario.token_expires_in : null) as number | null;
    this.token_scope = (Object.prototype.hasOwnProperty.call(scenario, 'token_scope')
      ? scenario.token_scope : null) as string | null;
    this.user_first_name = (Object.prototype.hasOwnProperty.call(scenario, 'user_first_name')
      ? scenario.user_first_name : null) as string | null;
    this.user_last_name = (Object.prototype.hasOwnProperty.call(scenario, 'user_last_name')
      ? scenario.user_last_name : null) as string | null;
    this.budget_limit = (Object.prototype.hasOwnProperty.call(scenario, 'budget_limit')
      ? scenario.budget_limit : null) as Numeric | null;
    this.long_context = longContext;
    this._flight_cost_lookup = {};
    if (longContext) {
      this._addCreditCards();
      this._addBookingRecords();
    }
  }

  _addCreditCards(): void {
    for (const [cardId, info] of CREDIT_CARD_EXTENSION_MAP) {
      if (!this.credit_card_list.has(cardId)) {
        this.credit_card_list.set(cardId, info);
      }
    }
  }

  _addBookingRecords(): void {
    for (const [bookingId, info] of Object.entries(BOOKING_RECORD_EXTENSION_MAP)) {
      if (!this.booking_record.has(bookingId)) {
        this.booking_record.set(bookingId, info);
      }
    }
  }

  authenticate_travel(
    _clientId: string,
    _clientSecret: string,
    _refreshToken: string,
    grantType: string,
    userFirstName: string,
    userLastName: string,
  ): Record<string, unknown> {
    this.token_expires_in = 2;
    this.access_token = String(this._random.randint(100000, 999999));
    this.token_type = 'Bearer';
    this.token_scope = grantType;
    this.user_first_name = userFirstName;
    this.user_last_name = userLastName;
    return {
      expires_in: 2,
      access_token: this.access_token,
      token_type: 'Bearer',
      scope: grantType,
    };
  }

  travel_get_login_status(): Record<string, unknown> {
    const notLoggedIn = this.token_expires_in === null || this.token_expires_in === 0;
    return { status: !notLoggedIn };
  }

  get_budget_fiscal_year(): Record<string, unknown> {
    return { budget_fiscal_year: '2018' };
  }

  register_credit_card(
    accessToken: string,
    cardNumber: string,
    expirationDate: string,
    cardholderName: string,
    cardVerificationNumber: string,
  ): Record<string, unknown> {
    if (this.token_expires_in === null) return { error: 'Token not initialized' };
    if (this.token_expires_in === 0) return { error: 'Token expired' };
    if (accessToken !== this.access_token) return { error: 'Invalid access token' };
    if (this.credit_card_list.has(cardNumber)) {
      return { error: 'Card already registered' };
    }
    const cardId = String(this._random.randint(100000000000, 999999999999));
    this.credit_card_list.set(cardId, {
      card_number: cardNumber,
      expiration_date: expirationDate,
      cardholder_name: cardholderName,
      card_verification_number: cardVerificationNumber,
      balance: this._random.randint(10000, 99999),
    });
    return { card_id: cardId };
  }

  get_flight_cost(
    travelFrom: string,
    travelTo: string,
    travelDate: string,
    travelClass: string,
  ): Record<string, unknown> {
    const pair = `${travelFrom}|${travelTo}`;
    if (!Object.prototype.hasOwnProperty.call(BFCL_BASE_COSTS, pair)) {
      throw new Error('No available route for the given airports.');
    }
    const baseCost = BASE_COSTS[pair]!;
    let factor: number;
    if (travelClass === 'economy') factor = 1;
    else if (travelClass === 'business') factor = 2;
    else if (travelClass === 'first') factor = 5;
    else throw new Error('Invalid travel class. Options are: economy, business, first.');
    let digitSum = 0;
    for (const ch of String(travelDate)) {
      if (ch >= '0' && ch <= '9') digitSum += Number(ch);
    }
    const dateMultiplier = digitSum % 2 === 0 ? 2 : 1;
    if (this.long_context) {
      this._flight_cost_lookup = {};
      const list: PyFloat[] = [];
      for (const [key, base] of Object.entries(BASE_COSTS)) {
        const [from, to] = key.split('|');
        const cost = pyFloat(base * factor * dateMultiplier);
        this._flight_cost_lookup[`${from}|${to}|${travelClass}|${travelDate}`] = { cost };
        list.push(cost);
      }
      return { travel_cost_list: list };
    }
    const cost = pyFloat(baseCost * factor * dateMultiplier);
    this._flight_cost_lookup = { [`${travelFrom}|${travelTo}|${travelClass}|${travelDate}`]: { cost } };
    return { travel_cost_list: [cost] };
  }

  get_credit_card_balance(accessToken: string, cardId: string): Record<string, unknown> {
    if (this.token_expires_in === 0) return { error: 'Token expired' };
    if (accessToken !== this.access_token) return { error: 'Invalid access token' };
    if (!this.credit_card_list.has(cardId)) {
      const keys = `[${[...this.credit_card_list.keys()].map((key) => `'${key}'`).join(', ')}]`;
      return { error: `Card not registered. Here are a list of card_id's: ${keys}` };
    }
    return { card_balance: this.credit_card_list.get(cardId)!.balance };
  }

  book_flight(
    accessToken: string,
    cardId: string,
    travelDate: string,
    travelFrom: string,
    travelTo: string,
    travelClass: string,
  ): Record<string, unknown> {
    if (this.token_expires_in === 0) return { booking_status: false, error: 'Token expired' };
    if (accessToken !== this.access_token) return { booking_status: false, error: 'Invalid access token' };
    if (!this.credit_card_list.has(cardId)) {
      return { booking_status: false, error: 'Card not registered' };
    }
    const card = this.credit_card_list.get(cardId)!;
    if (!Object.prototype.hasOwnProperty.call(card, 'balance')) {
      return { booking_status: false, error: 'Balance not found' };
    }
    if (!AIRPORTS.includes(travelFrom)) {
      return { booking_status: false, error: `Invalid departure airport code: ${pyStr(travelFrom)}` };
    }
    if (!AIRPORTS.includes(travelTo)) {
      return { booking_status: false, error: `Invalid destination airport code: ${pyStr(travelTo)}` };
    }
    try {
      parseDateOnly(travelDate);
    } catch {
      return { booking_status: false, error: 'Invalid date format. Use YYYY-MM-DD.' };
    }
    const validClasses = ['economy', 'business', 'first'];
    if (!validClasses.includes(travelClass)) {
      return {
        booking_status: false,
        error: `Invalid travel class. Must be one of {'economy', 'business', 'first'}`,
      };
    }
    let travelCost!: PyFloat;
    try {
      this.get_flight_cost(travelFrom, travelTo, travelDate, travelClass);
      const key = `${travelFrom}|${travelTo}|${travelClass}|${travelDate}`;
      travelCost = this._flight_cost_lookup[key]!.cost;
    } catch (error) {
      return {
        booking_status: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (num(card.balance) < num(travelCost)) {
      return { booking_status: false, error: 'Insufficient funds' };
    }
    if (this.budget_limit !== null && num(card.balance) < num(this.budget_limit)) {
      return { booking_status: false, error: 'Balance is less than budget limit' };
    }
    card.balance = pySub(card.balance, travelCost);
    const bookingId = String(this._random.randint(1000000, 9999999));
    const transactionId = String(this._random.randint(10000000, 99999999));
    this.booking_record.set(bookingId, {
      card_id: cardId,
      travel_date: travelDate,
      travel_from: travelFrom,
      travel_to: travelTo,
      travel_class: travelClass,
      travel_cost: travelCost,
      transaction_id: transactionId,
    });
    return {
      booking_id: bookingId,
      transaction_id: transactionId,
      booking_status: true,
      booking_history: this.long_context ? this.booking_record : {},
    };
  }

  retrieve_invoice(
    accessToken: string,
    bookingId: string | null = null,
    _insuranceId: string | null = null,
  ): Record<string, unknown> {
    if (this.token_expires_in === 0) return { error: 'Token expired' };
    if (accessToken !== this.access_token) return { error: 'Invalid access token' };
    if (bookingId === null || !this.booking_record.has(bookingId)) {
      return { error: 'Booking not found' };
    }
    const record = this.booking_record.get(bookingId)!;
    return {
      invoice: {
        booking_id: bookingId,
        travel_date: record.travel_date,
        travel_from: record.travel_from,
        travel_to: record.travel_to,
        travel_class: record.travel_class,
        travel_cost: record.travel_cost,
        transaction_id: record.transaction_id,
      },
    };
  }

  get_booking_history(accessToken: string): Record<string, unknown> {
    if (this.token_expires_in === 0) return { error: 'Token expired' };
    if (accessToken !== this.access_token) return { error: 'Invalid access token' };
    return { booking_history: this.booking_record };
  }

  list_all_airports(): string[] {
    return AIRPORTS;
  }

  cancel_booking(accessToken: string, bookingId: string): Record<string, unknown> {
    if (this.token_expires_in === 0) return { cancel_status: false, error: 'Token expired' };
    if (accessToken !== this.access_token) return { cancel_status: false, error: 'Invalid access token' };
    if (!this.booking_record.has(bookingId)) {
      return { cancel_status: false, error: 'Booking not found' };
    }
    const record = this.booking_record.get(bookingId)!;
    const card = this.credit_card_list.get(record.card_id)!;
    card.balance = pyAdd(card.balance, record.travel_cost);
    this.booking_record.delete(bookingId);
    return { cancel_status: true };
  }

  compute_exchange_rate(baseCurrency: string, targetCurrency: string, value: Numeric): Record<string, unknown> {
    for (const [from, to, rate] of EXCHANGE_RATES) {
      if (baseCurrency === from && targetCurrency === to) {
        return { exchanged_value: pyFloat(num(value) * rate) };
      }
      if (baseCurrency === to && targetCurrency === from) {
        return { exchanged_value: pyRound(pyFloat(num(value) / rate), 2) };
      }
    }
    throw new Error('No available exchange rate for the given currencies.');
  }

  verify_traveler_information(
    firstName: string,
    lastName: string,
    dateOfBirth: string,
    passportNumber: string,
  ): Record<string, unknown> {
    if (this.user_first_name !== firstName || this.user_last_name !== lastName) {
      return {
        verification_status: false,
        verification_failure: `Cannot book flight information for another user.Expected ${pyStr(this.user_first_name)} ${pyStr(this.user_last_name)}, got ${pyStr(firstName)} ${pyStr(lastName)}`,
      };
    }
    let birth!: Date;
    try {
      birth = parseDateOnly(dateOfBirth);
    } catch {
      return {
        verification_status: false,
        verification_failure: 'Invalid date of birth format. Please use YYYY-MM-DD.',
      };
    }
    const today = new Date();
    let age = today.getFullYear() - birth.getFullYear();
    if (today.getMonth() < birth.getMonth()
      || (today.getMonth() === birth.getMonth() && today.getDate() < birth.getDate())) {
      age -= 1;
    }
    if (age < 18) {
      return { verification_status: false, verification_failure: 'Traveler must be at least 18 years old.' };
    }
    if (!String(passportNumber).startsWith('US')) {
      return { verification_status: false, verification_failure: 'Passport must be issued by the United States.' };
    }
    return { verification_status: true };
  }

  set_budget_limit(accessToken: string, budgetLimit: unknown): Record<string, unknown> {
    if (this.token_expires_in === 0) return { error: 'Token expired' };
    if (accessToken !== this.access_token) return { error: 'Invalid access token' };
    const value = pyFloat(num(budgetLimit));
    this.budget_limit = value;
    return { budget_limit: value };
  }

  get_nearest_airport_by_city(location: string): Record<string, unknown> {
    return {
      nearest_airport: Object.prototype.hasOwnProperty.call(AIRPORT_BY_CITY, location)
        ? AIRPORT_BY_CITY[location]! : 'Unknown',
    };
  }

  purchase_insurance(
    accessToken: string,
    _insuranceType: string,
    bookingId: string,
    insuranceCost: unknown,
    cardId: string,
  ): Record<string, unknown> {
    if (this.token_expires_in === 0) {
      return { insurance_status: false, error: 'Token expired' };
    }
    if (accessToken !== this.access_token) {
      return { insurance_status: false, error: 'Invalid access token' };
    }
    if (this.budget_limit !== null && num(this.budget_limit) < num(insuranceCost)) {
      return { insurance_status: false, error: 'Exceeded budget limit' };
    }
    if (!this.booking_record.has(bookingId)) {
      return { insurance_status: false, error: 'Booking not found' };
    }
    if (!this.credit_card_list.has(cardId)) {
      return { insurance_status: false, error: 'Credit card not registered' };
    }
    const card = this.credit_card_list.get(cardId)!;
    card.balance = pySub(card.balance, insuranceCost);
    return {
      insurance_id: String(this._random.randint(100000000, 999999999)),
      insurance_status: true,
    };
  }

  contact_customer_support(bookingId: string): Record<string, unknown> {
    if (!this.booking_record.has(bookingId)) {
      return { error: 'Booking not found' };
    }
    return {
      customer_support_message: 'Thank you for contacting customer support. Your message has been received and we will get back to you shortly.',
    };
  }

  get_all_credit_cards(): Record<string, unknown> {
    return { credit_card_list: this.credit_card_list };
  }

  override stateView(): Record<string, unknown> {
    return {
      credit_card_list: this.credit_card_list,
      booking_record: this.booking_record,
      access_token: this.access_token,
      token_type: this.token_type,
      token_expires_in: this.token_expires_in,
      token_scope: this.token_scope,
      user_first_name: this.user_first_name,
      user_last_name: this.user_last_name,
      budget_limit: this.budget_limit,
      long_context: this.long_context,
    };
  }
}
