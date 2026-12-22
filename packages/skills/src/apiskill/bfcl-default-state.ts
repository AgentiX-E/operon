// Upstream `TradingBot` DEFAULT_STATE literal
// (`func_source_code/trading_bot.py` at commit 6ea5797).
//
// Parsed per scenario load through `parsePyJson` so Python floats keep their
// `PyFloat` tag and each instance receives an isolated copy (upstream
// `deepcopy(DEFAULT_STATE)`), including the two seed orders and the stock
// quote table.
import { parsePyJson } from './py-runtime.js';
import type { PyFloat } from './py-runtime.js';

type TradingBotDefaultOrder = {
  id: number;
  order_type: string;
  symbol: string;
  price: PyFloat;
  amount: number;
  status: string;
};

type TradingBotDefaultStock = {
  price: PyFloat;
  percent_change: PyFloat;
  volume: PyFloat;
  'MA(5)': PyFloat;
  'MA(20)': PyFloat;
};

type TradingBotDefaultAccountInfo = {
  account_id: number;
  balance: PyFloat;
  binding_card: number;
};

type TradingBotDefaultState = {
  orders: Record<string, TradingBotDefaultOrder>;
  account_info: TradingBotDefaultAccountInfo;
  authenticated: boolean;
  market_status: string;
  order_counter: number;
  stocks: Record<string, TradingBotDefaultStock>;
  watch_list: string[];
  transaction_history: unknown[];
  random_seed: number;
};

const TRADING_BOT_DEFAULT_STATE_TEXT =
  "{\"orders\": {\"12345\": {\"id\": 12345, \"order_type\": \"Buy\", \"symbol\": \"AAPL\", \"price\": 210.65, \"amount\": 10, \"status\": \"Completed\"}, \"12446\": {\"id\": 12446, \"order_type\": \"Sell\", \"symbol\": \"GOOG\", \"price\": 2840.56, \"amount\": 5, \"status\": \"Pending\"}}, \"account_info\": {\"account_id\": 12345, \"balance\": 10000.0, \"binding_card\": 1974202140965533}, \"authenticated\": false, \"market_status\": \"Closed\", \"order_counter\": 12446, \"stocks\": {\"AAPL\": {\"price\": 227.16, \"percent_change\": 0.17, \"volume\": 2.552, \"MA(5)\": 227.11, \"MA(20)\": 227.09}, \"GOOG\": {\"price\": 2840.34, \"percent_change\": 0.24, \"volume\": 1.123, \"MA(5)\": 2835.67, \"MA(20)\": 2842.15}, \"TSLA\": {\"price\": 667.92, \"percent_change\": -0.12, \"volume\": 1.654, \"MA(5)\": 671.15, \"MA(20)\": 668.2}, \"MSFT\": {\"price\": 310.23, \"percent_change\": 0.09, \"volume\": 3.234, \"MA(5)\": 309.88, \"MA(20)\": 310.11}, \"NVDA\": {\"price\": 220.34, \"percent_change\": 0.34, \"volume\": 1.234, \"MA(5)\": 220.45, \"MA(20)\": 220.67}, \"ALPH\": {\"price\": 1320.45, \"percent_change\": -0.08, \"volume\": 1.567, \"MA(5)\": 1321.12, \"MA(20)\": 1325.78}, \"OMEG\": {\"price\": 457.23, \"percent_change\": 0.12, \"volume\": 2.345, \"MA(5)\": 456.78, \"MA(20)\": 458.12}, \"QUAS\": {\"price\": 725.89, \"percent_change\": -0.03, \"volume\": 1.789, \"MA(5)\": 726.45, \"MA(20)\": 728.0}, \"NEPT\": {\"price\": 88.34, \"percent_change\": 0.19, \"volume\": 0.654, \"MA(5)\": 88.21, \"MA(20)\": 88.67}, \"SYNX\": {\"price\": 345.67, \"percent_change\": 0.11, \"volume\": 2.112, \"MA(5)\": 345.34, \"MA(20)\": 346.12}, \"ZETA\": {\"price\": 22.09, \"percent_change\": -0.05, \"volume\": 0.789, \"MA(5)\": 22.12, \"MA(20)\": 22.34}}, \"watch_list\": [\"NVDA\"], \"transaction_history\": [], \"random_seed\": 1053520}";

/** Fresh copy of the upstream TradingBot default state. */
export function createTradingBotDefaultState(): TradingBotDefaultState {
  const parsed: unknown = parsePyJson(TRADING_BOT_DEFAULT_STATE_TEXT);
  return parsed as TradingBotDefaultState;
}
