// Reference executor for upstream `TradingBot`
// (`func_source_code/trading_bot.py` at commit 6ea5797), including the
// long-context market-data extensions and the fixed-seed transaction history
// timestamps (clock 2024-09-01 10:30 local time, seed 1053520).

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { BFCL_LONG_CONTEXT } from './bfcl-long-context.js';
import { createTradingBotDefaultState } from './bfcl-default-state.js';
import { PyFloat, PyRandom, num, pyFloat, pyRepr, pyStr, pySub, pyAdd } from './py-runtime.js';

const {
  AUTOMOBILE_EXTENSION, MA_5_EXTENSION, MA_20_EXTENSION, ORDER_DETAIL_EXTENSION,
  TECHNOLOGY_EXTENSION, TRANSACTION_HISTORY_EXTENSION, WATCH_LIST_EXTENSION,
} = BFCL_LONG_CONTEXT;

const AUTOMOBILE_EXTENSION_LIST = AUTOMOBILE_EXTENSION as string[];
const MA_5_EXTENSION_VALUE: unknown = MA_5_EXTENSION;
const MA_20_EXTENSION_VALUE: unknown = MA_20_EXTENSION;
const ORDER_DETAIL_EXTENSION_MAP = ORDER_DETAIL_EXTENSION as Record<string, string>;
const TECHNOLOGY_EXTENSION_LIST = TECHNOLOGY_EXTENSION as string[];
const TRANSACTION_HISTORY_EXTENSION_LIST = TRANSACTION_HISTORY_EXTENSION as Array<Record<string, unknown>>;
const WATCH_LIST_EXTENSION_LIST = WATCH_LIST_EXTENSION as unknown[];

interface Order {
  id: number;
  order_type: unknown;
  symbol: unknown;
  price: unknown;
  amount: unknown;
  status: unknown;
  metadata?: Record<string, string>;
  [key: string]: unknown;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');
const pyKey = (value: unknown): unknown => {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === 'boolean') return Number(value);
  return value;
};
const formatLocal = (date: Date): string => (
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
  + `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
);

/** Format a date through the `%Y-%m-%d` pattern upstream parses. */
function parseDateOnly(text: unknown): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text));
  if (match === null) {
    throw new Error(`time data '${text}' does not match format '%Y-%m-%d'`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`day is out of range for month`);
  }
  return date;
}

function parseDateTime(text: unknown): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(text));
  if (match === null) throw new Error(`time data '${text}' does not match format '%Y-%m-%d %H:%M:%S'`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

export class TradingBot extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    get_current_time: [[]],
    get_symbol_by_name: [['name']],
    get_stock_info: [['symbol']],
    get_order_details: [['order_id']],
    cancel_order: [['order_id']],
    place_order: [['order_type', 'symbol', 'price', 'amount']],
    withdraw_funds: [['amount']],
    get_account_info: [[]],
    trading_login: [['username', 'password']],
    trading_get_login_status: [[]],
    trading_logout: [[]],
    fund_account: [['amount']],
    remove_stock_from_watchlist: [['symbol']],
    get_watchlist: [[]],
    get_order_history: [[]],
    get_transaction_history: [['start_date', 'end_date'], { start_date: null, end_date: null }],
    get_available_stocks: [['sector']],
    filter_stocks_by_price: [['stocks', 'min_price', 'max_price']],
    add_to_watchlist: [['stock']],
    notify_price_change: [['stocks', 'threshold']],
  });

  _random!: PyRandom;
  long_context!: boolean;
  orders!: Map<unknown, Order>;
  account_info!: Record<string, unknown>;
  authenticated!: boolean;
  market_status!: string;
  order_counter!: number;
  stocks!: Record<string, Record<string, unknown>>;
  watch_list!: string[];
  transaction_history!: Array<Record<string, unknown>>;

  _loadScenario(scenario: Record<string, unknown>, longContext: boolean): void {
    this.long_context = longContext;
    this._random = new PyRandom((Object.prototype.hasOwnProperty.call(scenario, 'random_seed')
      ? scenario.random_seed : 1053520) as number);
    const defaults = createTradingBotDefaultState() as {
      orders: Record<string, unknown>;
      account_info: Record<string, unknown>;
      authenticated: boolean;
      market_status: string;
      order_counter: number;
      stocks: Record<string, Record<string, unknown>>;
      watch_list: string[];
      transaction_history: Array<Record<string, unknown>>;
    };
    this.orders = new Map<unknown, Order>();
    const orders = (Object.prototype.hasOwnProperty.call(scenario, 'orders')
      ? scenario.orders : defaults.orders) as Record<string, unknown>;
    for (const [key, value] of Object.entries(orders)) {
      const orderKey = /^\d+$/.test(key) ? Number.parseInt(key, 10) : key;
      this.orders.set(orderKey, value as Order);
    }
    this.account_info = (Object.prototype.hasOwnProperty.call(scenario, 'account_info')
      ? scenario.account_info : defaults.account_info) as Record<string, unknown>;
    this.authenticated = (Object.prototype.hasOwnProperty.call(scenario, 'authenticated')
      ? scenario.authenticated : defaults.authenticated) as boolean;
    this.market_status = (Object.prototype.hasOwnProperty.call(scenario, 'market_status')
      ? scenario.market_status : defaults.market_status) as string;
    this.order_counter = (Object.prototype.hasOwnProperty.call(scenario, 'order_counter')
      ? scenario.order_counter : defaults.order_counter) as number;
    this.stocks = (Object.prototype.hasOwnProperty.call(scenario, 'stocks')
      ? scenario.stocks : defaults.stocks) as Record<string, Record<string, unknown>>;
    this.watch_list = (Object.prototype.hasOwnProperty.call(scenario, 'watch_list')
      ? scenario.watch_list : defaults.watch_list) as string[];
    this.transaction_history = (Object.prototype.hasOwnProperty.call(scenario, 'transaction_history')
      ? scenario.transaction_history : defaults.transaction_history) as Array<Record<string, unknown>>;
  }

  _generateTransactionTimestamp(): string {
    const start = new Date(2024, 8, 1, 10, 30, 0).getTime();
    const end = new Date(2024, 8, 2, 10, 30, 0).getTime();
    const stamp = this._random.randint(Math.floor(start / 1000), Math.floor(end / 1000));
    return formatLocal(new Date(stamp * 1000));
  }

  get_current_time(): Record<string, unknown> {
    return { current_time: '10:30 AM' };
  }

  get_symbol_by_name(name: string): Record<string, unknown> {
    const symbolMap: Record<string, string> = {
      Apple: 'AAPL', Google: 'GOOG', Tesla: 'TSLA', Microsoft: 'MSFT', Nvidia: 'NVDA',
      'Zeta Corp': 'ZETA', 'Alpha Tech': 'ALPH', 'Omega Industries': 'OMEG', 'Quasar Ltd.': 'QUAS',
      'Neptune Systems': 'NEPT', 'Synex Solutions': 'SYNX', Amazon: 'AMZN', Gorilla: 'GORI',
    };
    return { symbol: Object.prototype.hasOwnProperty.call(symbolMap, name) ? symbolMap[name]! : 'Stock not found' };
  }

  get_stock_info(symbol: string): Record<string, unknown> {
    if (!Object.prototype.hasOwnProperty.call(this.stocks, symbol)) {
      return { error: `Stock with symbol '${pyStr(symbol)}' not found.` };
    }
    if (this.long_context) {
      const stock: Record<string, unknown> = { ...this.stocks[symbol]! };
      stock['MA(5)'] = MA_5_EXTENSION_VALUE;
      stock['MA(20)'] = MA_20_EXTENSION_VALUE;
      return stock;
    }
    return this.stocks[symbol]!;
  }

  get_order_details(orderId: unknown): Record<string, unknown> {
    const key = pyKey(orderId);
    if (!this.orders.has(key)) {
      return {
        error: `Order with ID ${pyStr(orderId)} not found.Here is the list of orders_id: ${pyRepr([...this.orders.keys()])}`,
      };
    }
    if (this.long_context) {
      const order: Order = { ...this.orders.get(key)! };
      const symbol = String(order.symbol);
      const metadata: Record<string, string> = {};
      for (const [name, template] of Object.entries(ORDER_DETAIL_EXTENSION_MAP)) {
        metadata[name] = template.replaceAll('{symbol}', symbol);
      }
      order.metadata = metadata;
      return order;
    }
    return this.orders.get(key)!;
  }

  cancel_order(orderId: unknown): Record<string, unknown> {
    const key = pyKey(orderId);
    if (!this.orders.has(key)) return { error: `Order with ID ${pyStr(orderId)} not found.` };
    if (this.orders.get(key)!.status === 'Completed') {
      return { error: `Can't cancel order ${pyStr(orderId)}. Order is already completed.` };
    }
    this.orders.get(key)!.status = 'Cancelled';
    return { order_id: orderId, status: 'Cancelled' };
  }

  place_order(orderType: unknown, symbol: string, price: unknown, amount: unknown): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please log in to place an order.' };
    }
    if (!Object.prototype.hasOwnProperty.call(this.stocks, symbol)) {
      return { error: `Invalid stock symbol: ${pyStr(symbol)}` };
    }
    if (num(price) <= 0 || num(amount) <= 0) {
      return { error: 'Price and amount must be positive values.' };
    }
    if (String(orderType).toLowerCase() === 'buy') {
      const totalCost = num(price) * Math.trunc(num(amount));
      const balance = num(this.account_info.balance ?? 0);
      if (totalCost > balance) {
        return {
          error: `Insufficient funds: required $${totalCost.toFixed(2)} but only $${balance.toFixed(2)} available.`,
        };
      }
    }
    const priceValue = pyFloat(num(price));
    const orderId = this.order_counter;
    this.orders.set(orderId, {
      id: orderId, order_type: orderType, symbol, price: priceValue, amount, status: 'Open',
    });
    this.order_counter += 1;
    return {
      order_id: orderId, order_type: orderType, status: 'Pending', price: priceValue, amount,
    };
  }

  withdraw_funds(amount: unknown): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please log in to make a transaction.' };
    }
    if (this.market_status !== 'Open') {
      return { error: 'Market is closed. Transactions are not allowed.' };
    }
    if (num(amount) <= 0) return { error: 'Transaction amount must be positive.' };
    const balance = num(this.account_info.balance ?? 0);
    if (num(amount) > balance) {
      return { error: 'Insufficient funds for withdrawal.' };
    }
    this.account_info.balance = pySub(this.account_info.balance, amount);
    this.transaction_history.push({
      type: 'withdrawal', amount, timestamp: this._generateTransactionTimestamp(),
    });
    return { status: 'Withdrawal successful', new_balance: this.account_info.balance };
  }

  get_account_info(): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please log in to view account information.' };
    }
    return this.account_info;
  }

  trading_login(): Record<string, unknown> {
    if (this.authenticated) return { status: 'Already logged in' };
    this.authenticated = true;
    return { status: 'Logged in successfully' };
  }

  trading_get_login_status(): Record<string, unknown> {
    return { status: Boolean(this.authenticated) };
  }

  trading_logout(): Record<string, unknown> {
    if (!this.authenticated) return { status: 'No user is currently logged in' };
    this.authenticated = false;
    return { status: 'Logged out successfully' };
  }

  fund_account(amount: unknown): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please log in to fund the account.' };
    }
    if (num(amount) <= 0) return { error: 'Funding amount must be positive.' };
    this.account_info.balance = pyAdd(this.account_info.balance ?? pyFloat(0), amount);
    this.transaction_history.push({
      type: 'deposit', amount, timestamp: this._generateTransactionTimestamp(),
    });
    return { status: 'Account funded successfully', new_balance: this.account_info.balance };
  }

  remove_stock_from_watchlist(symbol: string): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please log in to modify the watchlist.' };
    }
    const index = this.watch_list.indexOf(symbol);
    if (index === -1) return { error: `Stock ${pyStr(symbol)} not found in watchlist.` };
    this.watch_list.splice(index, 1);
    return { status: `Stock ${pyStr(symbol)} removed from watchlist successfully.` };
  }

  get_watchlist(): unknown[] | Record<string, unknown> {
    if (!this.authenticated) {
      return ['Error: User not authenticated. Please log in to view the watchlist.'];
    }
    if (this.long_context) {
      const watchList = [...this.watch_list, ...WATCH_LIST_EXTENSION_LIST];
      return watchList;
    }
    return { watchlist: this.watch_list };
  }

  get_order_history(): unknown[] | Record<string, unknown> {
    if (!this.authenticated) {
      return [{ error: 'User not authenticated. Please log in to view order history.' }];
    }
    return { history: [...this.orders.keys()] };
  }

  get_transaction_history(
    startDate: unknown = null,
    endDate: unknown = null,
  ): Array<Record<string, unknown>> | Record<string, unknown> {
    if (!this.authenticated) {
      return [{ error: 'User not authenticated. Please log in to view transaction history.' }];
    }
    const start = startDate ? parseDateOnly(startDate).getTime() : -Infinity;
    const end = endDate ? parseDateOnly(endDate).getTime() : Infinity;
    const filtered = this.transaction_history.filter((transaction) => {
      const at = parseDateTime(transaction.timestamp);
      return at >= start && at <= end;
    });
    if (this.long_context) filtered.push(...TRANSACTION_HISTORY_EXTENSION_LIST);
    return { transaction_history: filtered };
  }

  get_available_stocks(sector: string): Record<string, unknown> {
    const sectorMap: Record<string, string[]> = {
      Technology: ['AAPL', 'GOOG', 'MSFT', 'NVDA'],
      Automobile: ['TSLA', 'F', 'GM'],
    };
    if (this.long_context) {
      sectorMap['Technology']!.push(...TECHNOLOGY_EXTENSION_LIST);
      sectorMap['Automobile']!.push(...AUTOMOBILE_EXTENSION_LIST);
    }
    return { stock_list: Object.prototype.hasOwnProperty.call(sectorMap, sector) ? sectorMap[sector]! : [] };
  }

  filter_stocks_by_price(stocks: string[], minPrice: unknown, maxPrice: unknown): Record<string, unknown> {
    const filtered = stocks.filter((symbol) => {
      const stock: Record<string, unknown> = Object.prototype.hasOwnProperty.call(this.stocks, symbol)
        ? this.stocks[symbol]! : {};
      const price = Object.prototype.hasOwnProperty.call(stock, 'price') ? num(stock.price) : 0;
      return price >= num(minPrice) && price <= num(maxPrice);
    });
    return { filtered_stocks: filtered };
  }

  add_to_watchlist(stock: string): Record<string, unknown> {
    if (!this.watch_list.includes(stock) && Object.prototype.hasOwnProperty.call(this.stocks, stock)) {
      this.watch_list.push(stock);
    }
    return { watchlist: this.watch_list };
  }

  notify_price_change(stocks: string[], threshold: unknown): Record<string, unknown> {
    const changed = stocks.filter((symbol) => (
      Object.prototype.hasOwnProperty.call(this.stocks, symbol)
      && Math.abs(num(this.stocks[symbol]!.percent_change)) >= num(threshold)
    ));
    if (changed.length > 0) {
      return { notification: `Stocks ${changed.join(', ')} have significant price changes.` };
    }
    return { notification: 'No significant price changes in the selected stocks.' };
  }

  override stateView(): Record<string, unknown> {
    return {
      orders: this.orders,
      account_info: this.account_info,
      authenticated: this.authenticated,
      market_status: this.market_status,
      order_counter: this.order_counter,
      stocks: this.stocks,
      watch_list: this.watch_list,
      transaction_history: this.transaction_history,
      long_context: this.long_context,
    };
  }
}
