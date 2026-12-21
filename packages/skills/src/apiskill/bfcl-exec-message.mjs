// Reference executor for upstream `MessageAPI`
// (`func_source_code/message_api.py` at commit 6ea5797).
//
// `generated_ids` mirrors the Python set of issued message ids; `_random`
// reproduces CPython `random.Random(seed)` so `initiated message ids follow
// the same sequence as the upstream checker (default seed 200191).

import { BfclApiClass, signatures } from './bfcl-exec-base.mjs';
import { PyRandom, pyRepr, pyStr } from './py-runtime.mjs';

const DEFAULT_USER_MAP = { Alice: 'USR001', Bob: 'USR002', Catherine: 'USR003', Daniel: 'USR004' };
const DEFAULT_INBOX = [
  { USR002: 'My name is Alice. I want to connect.' },
  { USR003: 'Could you upload the file?' },
  { USR004: 'Could you upload the file?' },
];

export class MessageAPI extends BfclApiClass {
  static signatures = signatures({
    list_users: [[]],
    get_user_id: [['user']],
    message_login: [['user_id']],
    message_get_login_status: [[]],
    send_message: [['receiver_id', 'message']],
    delete_message: [['receiver_id']],
    view_messages_sent: [[]],
    add_contact: [['user_name']],
    search_messages: [['keyword']],
    get_message_stats: [[]],
  });

  _loadScenario(scenario) {
    this._random = new PyRandom(Object.prototype.hasOwnProperty.call(scenario, 'random_seed')
      ? scenario.random_seed : 200191);
    this.generated_ids = new Set(Object.prototype.hasOwnProperty.call(scenario, 'generated_ids')
      ? [...scenario.generated_ids] : []);
    this.user_count = Object.prototype.hasOwnProperty.call(scenario, 'user_count')
      ? scenario.user_count : 4;
    this.user_map = Object.prototype.hasOwnProperty.call(scenario, 'user_map')
      ? scenario.user_map : { ...DEFAULT_USER_MAP };
    this.inbox = Object.prototype.hasOwnProperty.call(scenario, 'inbox')
      ? scenario.inbox : DEFAULT_INBOX.map((item) => ({ ...item }));
    this.message_count = Object.prototype.hasOwnProperty.call(scenario, 'message_count')
      ? scenario.message_count : 3;
    this.current_user = Object.prototype.hasOwnProperty.call(scenario, 'current_user')
      ? scenario.current_user : null;
  }

  _generateId() {
    let newId = this._random.randint(10000, 99999);
    while (this.generated_ids.has(newId)) newId = this._random.randint(10000, 99999);
    this.generated_ids.add(newId);
    return { new_id: newId };
  }

  list_users() {
    return { user_list: Object.keys(this.user_map) };
  }

  get_user_id(user) {
    if (!Object.prototype.hasOwnProperty.call(this.user_map, user)) {
      return { error: `User '${pyStr(user)}' not found in the workspace.` };
    }
    return { user_id: this.user_map[user] };
  }

  message_login(userId) {
    if (!Object.values(this.user_map).includes(userId)) {
      return { login_status: false, message: `User ID '${pyStr(userId)}' not found.` };
    }
    this.current_user = userId;
    return { login_status: true, message: `User '${pyStr(userId)}' logged in successfully.` };
  }

  message_get_login_status() {
    return { login_status: Boolean(this.current_user) };
  }

  send_message(receiverId, message) {
    if (!this.current_user) return { error: 'No user is currently logged in.' };
    if (!Object.values(this.user_map).includes(receiverId)) {
      return { error: `Receiver ID '${pyStr(receiverId)}' not found.` };
    }
    const messageId = this._generateId();
    this.inbox.push({ [receiverId]: message });
    this.message_count += 1;
    return {
      sent_status: true,
      message_id: messageId,
      message: `Message sent to '${pyStr(receiverId)}' successfully.`,
    };
  }

  delete_message(receiverId) {
    if (!this.current_user) return { error: 'No user is currently logged in.' };
    for (let at = this.inbox.length - 1; at >= 0; at -= 1) {
      const message = this.inbox[at];
      const receiver = Object.keys(message)[0];
      if (receiver === receiverId) {
        const rendered = pyRepr(message);
        const index = this.inbox.findIndex((item) => pyRepr(item) === rendered);
        this.inbox.splice(index, 1);
        return {
          deleted_status: true,
          receiver_id: receiver,
          message: `Receiver ${pyStr(receiverId)}'s latest message deleted successfully.`,
        };
      }
    }
    return { error: `Receiver ID ${pyStr(receiverId)} not found.` };
  }

  view_messages_sent() {
    if (!this.current_user) return { error: 'No user is currently logged in.' };
    const sentMessages = {};
    for (const message of this.inbox) {
      const [receiver, content] = Object.entries(message)[0];
      if (!Object.prototype.hasOwnProperty.call(sentMessages, receiver)) {
        sentMessages[receiver] = [content];
      } else {
        sentMessages[receiver].push(content);
      }
    }
    return { messages: sentMessages };
  }

  add_contact(userName) {
    if (Object.prototype.hasOwnProperty.call(this.user_map, userName)) {
      return { error: `User name '${pyStr(userName)}' already exists.` };
    }
    this.user_count += 1;
    const userId = `USR${String(this.user_count).padStart(3, '0')}`;
    if (Object.values(this.user_map).includes(userId)) {
      return { error: `User ID '${userId}' already exists.` };
    }
    this.user_map[userName] = userId;
    return { added_status: true, user_id: userId, message: `Contact '${pyStr(userName)}' added successfully.` };
  }

  search_messages(keyword) {
    if (!this.current_user) return { error: 'No user is currently logged in.' };
    const needle = String(keyword).toLowerCase();
    const results = [];
    for (const messageData of this.inbox) {
      const [receiverId, content] = Object.entries(messageData)[0];
      if (String(content).toLowerCase().includes(needle)) {
        results.push({ receiver_id: receiverId, message: content });
      }
    }
    return { results };
  }

  get_message_stats() {
    if (!this.current_user) return { error: 'No user is currently logged in.' };
    let receivedCount = 0;
    const contacts = new Set();
    for (const messageData of this.inbox) {
      const [receiverId] = Object.entries(messageData)[0];
      receivedCount += 1;
      contacts.add(receiverId);
    }
    return { stats: { received_count: receivedCount, total_contacts: contacts.size } };
  }

  stateView() {
    return {
      generated_ids: [...this.generated_ids].sort((a, b) => a - b),
      user_count: this.user_count,
      user_map: this.user_map,
      inbox: this.inbox,
      message_count: this.message_count,
      current_user: this.current_user,
    };
  }
}
