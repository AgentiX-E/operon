import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, BFCL_API_CLASSES, BFCL_STATELESS_CLASSES, BFCL_LONG_CONTEXT, BFCL_BASE_COSTS,
  BfclApiClass, BfclWorld, createBfclWorld, createTradingBotDefaultState,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;
const asValue = <T>(value: unknown): T => value as T;

test('createBfclWorld validates its specification and rejects unknown classes', async () => {
  for (const spec of [undefined, null, 'x', 5, []]) {
    assert.throws(() => createBfclWorld(spec), isInput);
  }
  assert.throws(() => createBfclWorld({ involvedClasses: [] }), /non-empty involvedClasses/);
  assert.throws(() => createBfclWorld({ involvedClasses: 'MathAPI' }), /non-empty involvedClasses/);
  assert.throws(() => createBfclWorld({ involvedClasses: ['NopeAPI'] }), /unknown BFCL API class/);
  assert.throws(() => createBfclWorld({ involvedClasses: [5] }), /unknown BFCL API class/);
  assert.throws(() => createBfclWorld({ involvedClasses: ['MathAPI'], initialConfig: 'bad' }), /initialConfig must be an object/);
  assert.throws(() => createBfclWorld({ involvedClasses: ['MathAPI'], longContext: 'yes' }), /longContext must be a boolean/);
  const world = createBfclWorld({ involvedClasses: ['MathAPI', 'MathAPI'], initialConfig: { MathAPI: { bogus: 1 } }, longContext: false });
  assert.ok(world instanceof BfclWorld);
  assert.deepEqual(world.involvedClasses, ['MathAPI', 'MathAPI']);
  assert.equal(world.longContext, false);
  assert.deepEqual(world.state(), { MathAPI: {} });
  assert.deepEqual(BFCL_STATELESS_CLASSES, ['MathAPI']);
  assert.equal(Object.keys(BFCL_API_CLASSES).length, 11);
});

test('BfclWorld executes calls, isolates instances and guards blocked names', async () => {
  const scenario = {
    root: {
      '/': {
        contents: {
          docs: { type: 'directory', contents: {} },
          'note.txt': { type: 'file', content: 'hello' },
        },
      },
    },
  };
  const initialConfig = { GorillaFileSystem: scenario };
  const world = createBfclWorld({ involvedClasses: ['GorillaFileSystem'], initialConfig, longContext: false });
  const other = createBfclWorld({ involvedClasses: ['GorillaFileSystem'], initialConfig, longContext: false });
  assert.deepEqual(world.execute(["echo('hi', 'note.txt')"]), ['None']);
  const worldState = asValue<{
    GorillaFileSystem: { root: { contents: Record<string, { content: string }> } };
  }>(world.state());
  const otherState = asValue<typeof worldState>(other.state());
  assert.equal(worldState.GorillaFileSystem.root.contents['note.txt']!.content, 'hi');
  assert.equal(otherState.GorillaFileSystem.root.contents['note.txt']!.content, 'hello');
  assert.equal(initialConfig.GorillaFileSystem.root['/'].contents['note.txt'].content, 'hello');

  assert.deepEqual(world.execute(['pwd()', "cd('docs')", 'pwd()', "cd('..')", 'pwd()']), [
    '{"current_working_directory": "//"}',
    '{"current_working_directory": "docs"}',
    '{"current_working_directory": "///docs"}',
    '{}',
    '{"current_working_directory": "//"}',
  ]);
  assert.equal(await world.executeOne("echo('line')"), '{"terminal_output": "line"}');
  for (const blocked of ['kill(1)', 'os.kill(1)', 'popen(1)', 'Popen(1)', 'run(1)', 'exit(1)', 'quit(1)', 'remove(1)', 'unlink(1)', 'mod.os.kill(1)']) {
    const name = blocked.replace(/^.*\./, '').replace(/\(.*$/, '');
    assert.equal(await world.executeOne(blocked), `Error during execution: Function call ${name} is not allowed.`);
  }
  assert.equal(await world.executeOne('  kill(1)'), "Error during execution: name 'kill' is not defined");
  assert.equal(await world.executeOne('nosuch(1)'), "Error during execution: name 'nosuch' is not defined");
  assert.match(await world.executeOne('NoSuchAPI.do(1)'), /^Error during execution: /);
  assert.match(await world.executeOne('not a call !!!'), /^Error during execution: /);
  assert.throws(() => world.execute('pwd()'), isInput);
  assert.throws(() => world.execute(null), isInput);
});

test('BfclApiClass.bindArguments mirrors CPython argument error messages', async () => {
  const math = new (BFCL_API_CLASSES.MathAPI!)();
  assert.equal(math.invoke('add', [1, 2]), '{"result": 3}');
  assert.equal(math.invoke('add', [], { a: 1, b: 2 }), '{"result": 3}');
  assert.equal(math.invoke('add', [1], { b: 2 }), '{"result": 3}');
  assert.equal(math.invoke('round_number', [1.5]), '{"result": 2.0}');
  assert.equal(math.invoke('kill', [1]), 'Error during execution: Function call kill is not allowed.');
  assert.equal(math.invoke('not_a_method', []), "Error during execution: name 'not_a_method' is not defined");
  assert.equal(math.invoke('add', [1, 2, 3]),
    'Error during execution: MathAPI.add() takes 3 positional arguments but 4 were given');
  assert.equal(math.invoke('round_number', [1.5, 2, 3]),
    'Error during execution: MathAPI.round_number() takes from 2 to 3 positional arguments but 4 were given');
  assert.equal(math.invoke('absolute_value', [1, 2]),
    'Error during execution: MathAPI.absolute_value() takes 2 positional arguments but 3 were given');
  assert.equal(math.invoke('add', []),
    "Error during execution: MathAPI.add() missing 2 required positional arguments: 'a' and 'b'");
  assert.equal(math.invoke('mean', []),
    "Error during execution: MathAPI.mean() missing 1 required positional argument: 'numbers'");
  assert.equal(math.invoke('add', [1], { a: 2 }),
    "Error during execution: MathAPI.add() got multiple values for argument 'a'");
  assert.equal(math.invoke('add', [1], { zzz: 2 }),
    "Error during execution: MathAPI.add() got an unexpected keyword argument 'zzz'");
  const ticket = new (BFCL_API_CLASSES.TicketAPI!)();
  assert.equal(ticket.invoke('create_ticket', []),
    "Error during execution: TicketAPI.create_ticket() missing 1 required positional argument: 'title'");
  assert.equal(ticket.invoke('create_ticket', ['t', 'd', 1, 'extra']),
    'Error during execution: TicketAPI.create_ticket() takes from 2 to 4 positional arguments but 5 were given');
  const travel = new (BFCL_API_CLASSES.TravelAPI!)();
  assert.equal(travel.invoke('authenticate_travel', []),
    "Error during execution: TravelAPI.authenticate_travel() missing 6 required positional arguments: "
    + "'client_id', 'client_secret', 'refresh_token', 'grant_type', 'user_first_name', and 'user_last_name'");
  const base = new BfclApiClass();
  assert.equal(base.invoke('anything', []), "Error during execution: name 'anything' is not defined");
  assert.equal(base.stateView().constructor, Object);
  class PlainThrow extends BfclApiClass {
    static override signatures = Object.freeze({ explode: { params: [], defaults: {} } });
    explode(): string { throw 'plain failure'; }
  }
  assert.equal(new PlainThrow().invoke('explode', []), 'Error during execution: plain failure');
});

test('BfclLongContext and default state data expose upstream extensions and fresh copies', async () => {
  assert.equal(Object.keys(BFCL_LONG_CONTEXT).length, 16);
  assert.ok(BFCL_LONG_CONTEXT.CREDIT_CARD_EXTENSION instanceof Map);
  assert.equal(BFCL_LONG_CONTEXT.CREDIT_CARD_EXTENSION.size, 22);
  assert.equal(BFCL_LONG_CONTEXT.WATCH_LIST_EXTENSION.length, 1001);
  const watchListLast = BFCL_LONG_CONTEXT.WATCH_LIST_EXTENSION.at(-1) as { __ellipsis: boolean };
  assert.equal(watchListLast.__ellipsis, true);
  assert.equal(Object.keys(BFCL_BASE_COSTS).length, 153);
  assert.ok(Object.isFrozen(BFCL_LONG_CONTEXT));
  const first = createTradingBotDefaultState();
  const second = createTradingBotDefaultState();
  assert.notEqual(first, second);
  assert.notEqual(first.orders, second.orders);
  assert.equal(first.orders['12345']!.id, 12345);
  assert.equal(Object.keys(first.stocks).length, 11);
  assert.equal(first.stocks.AAPL!.price.value, 227.16);
  assert.equal(first.random_seed, 1053520);
  assert.ok(Number.isInteger(first.orders['12446']!.amount));
});


test('BfclWorld defaults and zero-argument binding follow CPython messages', async () => {
  const world = createBfclWorld({ involvedClasses: ['GorillaFileSystem'] });
  assert.equal(world.longContext, false);
  assert.equal(asValue<{ GorillaFileSystem: { root: { type: string } } }>(world.state())
    .GorillaFileSystem.root.type, 'directory');
  const travel = new (BFCL_API_CLASSES.TravelAPI!)();
  assert.equal(travel.invoke('list_all_airports', [1]),
    'Error during execution: TravelAPI.list_all_airports() takes 1 positional argument but 2 were given');
  const travelWorld = createBfclWorld({
    involvedClasses: ['TravelAPI'],
    initialConfig: {
      TravelAPI: {
        access_token: 'TOKEN',
        token_expires_in: 2,
        credit_card_list: { C1: { balance: 100.0 } },
        booking_record: {
          B1: {
            card_id: 'C1', travel_date: '2024-08-15', travel_from: 'RMS', travel_to: 'SBK',
            travel_class: 'economy', travel_cost: 10.0, transaction_id: 'T1',
          },
        },
      },
    },
  });
  const invalidClass = await travelWorld.executeOne(
    "book_flight('TOKEN','C1','2024-08-15','RMS','SBK','vip')",
  );
  assert.match(invalidClass, /Invalid travel class\. Must be one of \{/);
  for (const name of ['economy', 'business', 'first']) assert.ok(invalidClass.includes(name));
});

test('MathAPI Python container and type-name semantics reject non-JSON values', async () => {
  const math = new (BFCL_API_CLASSES.MathAPI!)();
  assert.equal(math.invoke('mean', [new Set([1, 2, 3])]), '{"result": 2.0}');
  assert.equal(math.invoke('mean', [new Map([[1, 'a'], [3, 'b']])]), '{"result": 2.0}');
  assert.equal(math.invoke('mean', [new Set()]),
    '{"error": "Cannot calculate mean of an empty list"}');
  assert.equal(math.invoke('sum_values', [new Set([1, 2, 3])]), '{"result": 6}');
  assert.equal(math.invoke('sum_values', [new Map([[1, 'a'], [2, 'b']])]), '{"result": 3}');
  assert.equal(math.invoke('min_value', [[2.5, 2.4]]), '{"result": 2.4}');
  assert.equal(math.invoke('min_value', [[{}, {}]]),
    '{"error": "All elements in the list must be numbers"}');
  assert.equal(math.invoke('min_value', [[1, {}]]),
    '{"error": "All elements in the list must be numbers"}');
  assert.equal(math.invoke('logarithm', [8, 2, new Set()]),
    '{"error": "int() argument must be a string, a bytes-like object or a real number, not \'set\'"}');
  assert.equal(math.invoke('logarithm', [8, 2, undefined]),
    '{"error": "int() argument must be a string, a bytes-like object or a real number, not \'NoneType\'"}');
});

test('GorillaFileSystem find treats a slash-only path like the root', async () => {
  const scenario = {
    root: {
      '/': {
        contents: {
          docs: { type: 'directory', contents: { 'a.txt': { type: 'file', content: 'y' } } },
          'note.txt': { type: 'file', content: 'x' },
        },
      },
    },
  };
  const world = createBfclWorld({
    involvedClasses: ['GorillaFileSystem'], initialConfig: { GorillaFileSystem: scenario },
  });
  const rootFind = await world.executeOne("find('/')");
  assert.equal(rootFind, '{"matches": ["/docs", "/docs/a.txt", "/note.txt"]}');
  assert.equal(await world.executeOne("find('//')"), rootFind);
  const docsFind = await world.executeOne("find('/docs')");
  assert.equal(docsFind, '{"matches": ["/docs/a.txt"]}');
  assert.equal(await world.executeOne("find('/docs/')"), docsFind);
});

test('MessageAPI covers default and colliding generated ids', async () => {
  const fresh = createBfclWorld({
    involvedClasses: ['MessageAPI'], initialConfig: { MessageAPI: {} },
  });
  assert.deepEqual(fresh.execute(["message_login('USR001')", "send_message('USR002', 'hi')"]), [
    '{"login_status": true, "message": "User \'USR001\' logged in successfully."}',
    '{"sent_status": true, "message_id": {"new_id": 67410}, "message": "Message sent to \'USR002\' successfully."}',
  ]);
  assert.equal(asValue<{ MessageAPI: { generated_ids: number[] } }>(fresh.state())
    .MessageAPI.generated_ids[0], 67410);

  const colliding = createBfclWorld({
    involvedClasses: ['MessageAPI'], initialConfig: { MessageAPI: { generated_ids: [67410] } },
  });
  assert.deepEqual(colliding.execute(["message_login('USR001')", "send_message('USR002', 'hi')"]), [
    '{"login_status": true, "message": "User \'USR001\' logged in successfully."}',
    '{"sent_status": true, "message_id": {"new_id": 41772}, "message": "Message sent to \'USR002\' successfully."}',
  ]);
  assert.deepEqual(asValue<{ MessageAPI: { generated_ids: number[] } }>(colliding.state())
    .MessageAPI.generated_ids, [41772, 67410]);
});

test('TradingBot covers missing balance, invalid amounts and malformed transaction timestamps', async () => {
  const missing = createBfclWorld({
    involvedClasses: ['TradingBot'],
    initialConfig: { TradingBot: { authenticated: true, market_status: 'Open', account_info: {} } },
  });
  assert.equal(await missing.executeOne("place_order('buy', 'AAPL', 10, 1)"),
    '{"error": "Insufficient funds: required $10.00 but only $0.00 available."}');
  assert.equal(await missing.executeOne('withdraw_funds(0)'),
    '{"error": "Transaction amount must be positive."}');
  assert.equal(await missing.executeOne('withdraw_funds(10)'),
    '{"error": "Insufficient funds for withdrawal."}');
  assert.equal(asValue<{ TradingBot: { account_info: { balance?: unknown } } }>(missing.state())
    .TradingBot.account_info.balance, undefined);
  const funded = missing.execute(['fund_account(25)']);
  assert.deepEqual(funded, ['{"status": "Account funded successfully", "new_balance": 25.0}']);
  assert.equal(asValue<{ TradingBot: { account_info: { balance: { value: number } } } }>(missing.state())
    .TradingBot.account_info.balance.value, 25);

  const history = createBfclWorld({
    involvedClasses: ['TradingBot'],
    initialConfig: {
      TradingBot: {
        authenticated: true,
        transaction_history: [{ type: 'withdrawal', amount: 10, timestamp: 'bad-time' }],
      },
    },
  });
  assert.equal(await history.executeOne('get_transaction_history()'),
    "Error during execution: time data 'bad-time' does not match format '%Y-%m-%d %H:%M:%S'");

  const lowBalance = createBfclWorld({
    involvedClasses: ['TradingBot'],
    initialConfig: { TradingBot: { authenticated: true, market_status: 'Open', account_info: { balance: 100 } } },
  });
  assert.equal(await lowBalance.executeOne('withdraw_funds(1000)'),
    '{"error": "Insufficient funds for withdrawal."}');
});

test('VehicleControlAPI locking skips doors that are already locked', async () => {
  const world = createBfclWorld({
    involvedClasses: ['VehicleControlAPI'],
    initialConfig: {
      VehicleControlAPI: {
        doorStatus: { driver: 'locked', passenger: 'unlocked', rear_left: 'unlocked', rear_right: 'unlocked' },
      },
    },
  });
  assert.equal(await world.executeOne("lockDoors(False, ['driver', 'passenger'])"),
    '{"lockStatus": "locked", "remainingUnlockedDoors": 2}');
});
