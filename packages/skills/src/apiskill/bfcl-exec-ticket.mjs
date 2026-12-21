// Reference executor for upstream `TicketAPI`
// (`func_source_code/ticket_api.py` at commit 6ea5797).

import { BfclApiClass, signatures } from './bfcl-exec-base.mjs';
import { pyStr } from './py-runtime.mjs';

export class TicketAPI extends BfclApiClass {
  static signatures = signatures({
    create_ticket: [['title', 'description', 'priority'], { description: '', priority: 1 }],
    get_ticket: [['ticket_id']],
    close_ticket: [['ticket_id']],
    resolve_ticket: [['ticket_id', 'resolution']],
    edit_ticket: [['ticket_id', 'updates']],
    ticket_login: [['username', 'password']],
    ticket_get_login_status: [[]],
    logout: [[]],
    get_user_tickets: [['status'], { status: null }],
  });

  _loadScenario(scenario) {
    this.ticket_queue = Object.prototype.hasOwnProperty.call(scenario, 'ticket_queue')
      ? scenario.ticket_queue : [];
    this.ticket_counter = Object.prototype.hasOwnProperty.call(scenario, 'ticket_counter')
      ? scenario.ticket_counter : 1;
    this.current_user = Object.prototype.hasOwnProperty.call(scenario, 'current_user')
      ? scenario.current_user : null;
  }

  _findTicket(ticketId) {
    for (const ticket of this.ticket_queue) {
      if (ticket.id === ticketId) return ticket;
    }
    return null;
  }

  create_ticket(title, description = '', priority = 1) {
    if (!this.current_user) {
      return { error: 'User not authenticated. Please log in to create a ticket.' };
    }
    if (priority < 1 || priority > 5) {
      return { error: 'Invalid priority. Priority must be between 1 and 5.' };
    }
    const ticket = {
      id: this.ticket_counter,
      title,
      description,
      status: 'Open',
      priority,
      created_by: this.current_user,
    };
    this.ticket_queue.push(ticket);
    this.ticket_counter += 1;
    return ticket;
  }

  get_ticket(ticketId) {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    return ticket;
  }

  close_ticket(ticketId) {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    if (ticket.status === 'Closed') {
      return { error: `Ticket with ID ${pyStr(ticketId)} is already closed.` };
    }
    ticket.status = 'Closed';
    return { status: `Ticket ${pyStr(ticketId)} has been closed successfully.` };
  }

  resolve_ticket(ticketId, resolution) {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    if (ticket.status === 'Resolved') {
      return { error: `Ticket with ID ${pyStr(ticketId)} is already resolved.` };
    }
    ticket.status = 'Resolved';
    ticket.resolution = resolution;
    return { status: `Ticket ${pyStr(ticketId)} has been resolved successfully.` };
  }

  edit_ticket(ticketId, updates) {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    const validFields = new Set(['title', 'description', 'status', 'priority']);
    const invalid = Object.keys(updates).filter((field) => !validFields.has(field));
    if (invalid.length > 0) {
      return { error: `Invalid fields for update: ${invalid.join(', ')}` };
    }
    for (const [key, value] of Object.entries(updates)) {
      if (value !== null && value !== undefined) ticket[key] = value;
    }
    return { status: `Ticket ${pyStr(ticketId)} has been updated successfully.` };
  }

  ticket_login(username, password) {
    if (username && password) {
      this.current_user = username;
      return { success: true };
    }
    return { success: false };
  }

  ticket_get_login_status() {
    return { login_status: Boolean(this.current_user) };
  }

  logout() {
    if (this.current_user) {
      this.current_user = null;
      return { success: true };
    }
    return { success: false };
  }

  get_user_tickets(status = null) {
    if (!this.current_user) {
      return [{ error: 'User not authenticated. Please log in to view tickets.' }];
    }
    let tickets = this.ticket_queue.filter((ticket) => ticket.created_by === this.current_user);
    if (status) {
      tickets = tickets.filter((ticket) => ticket.status.toLowerCase() === String(status).toLowerCase());
    }
    return tickets;
  }
}
