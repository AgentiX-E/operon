// Reference executor for upstream `TicketAPI`
// (`func_source_code/ticket_api.py` at commit 6ea5797).

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { pyStr } from './py-runtime.js';

interface Ticket {
  id: number;
  title: unknown;
  description: unknown;
  status: string;
  priority: unknown;
  created_by: string | null;
  [key: string]: unknown;
}

export class TicketAPI extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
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

  ticket_queue!: Ticket[];
  ticket_counter!: number;
  current_user!: string | null;

  _loadScenario(scenario: Record<string, unknown>, _longContext?: boolean): void {
    this.ticket_queue = (Object.prototype.hasOwnProperty.call(scenario, 'ticket_queue')
      ? scenario.ticket_queue : []) as Ticket[];
    this.ticket_counter = (Object.prototype.hasOwnProperty.call(scenario, 'ticket_counter')
      ? scenario.ticket_counter : 1) as number;
    this.current_user = (Object.prototype.hasOwnProperty.call(scenario, 'current_user')
      ? scenario.current_user : null) as string | null;
  }

  _findTicket(ticketId: unknown): Ticket | null {
    for (const ticket of this.ticket_queue) {
      if (ticket.id === ticketId) return ticket;
    }
    return null;
  }

  create_ticket(title: unknown, description: unknown = '', priority: unknown = 1): Record<string, unknown> {
    if (!this.current_user) {
      return { error: 'User not authenticated. Please log in to create a ticket.' };
    }
    if ((priority as number) < 1 || (priority as number) > 5) {
      return { error: 'Invalid priority. Priority must be between 1 and 5.' };
    }
    const ticket: Ticket = {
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

  get_ticket(ticketId: unknown): Ticket | { error: string } {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    return ticket;
  }

  close_ticket(ticketId: unknown): Record<string, unknown> {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    if (ticket.status === 'Closed') {
      return { error: `Ticket with ID ${pyStr(ticketId)} is already closed.` };
    }
    ticket.status = 'Closed';
    return { status: `Ticket ${pyStr(ticketId)} has been closed successfully.` };
  }

  resolve_ticket(ticketId: unknown, resolution: unknown): Record<string, unknown> {
    const ticket = this._findTicket(ticketId);
    if (ticket === null) return { error: `Ticket with ID ${pyStr(ticketId)} not found.` };
    if (ticket.status === 'Resolved') {
      return { error: `Ticket with ID ${pyStr(ticketId)} is already resolved.` };
    }
    ticket.status = 'Resolved';
    ticket.resolution = resolution;
    return { status: `Ticket ${pyStr(ticketId)} has been resolved successfully.` };
  }

  edit_ticket(ticketId: unknown, updates: Record<string, unknown>): Record<string, unknown> {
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

  ticket_login(username: string, password: string): Record<string, unknown> {
    if (username && password) {
      this.current_user = username;
      return { success: true };
    }
    return { success: false };
  }

  ticket_get_login_status(): Record<string, unknown> {
    return { login_status: Boolean(this.current_user) };
  }

  logout(): Record<string, unknown> {
    if (this.current_user) {
      this.current_user = null;
      return { success: true };
    }
    return { success: false };
  }

  get_user_tickets(status: string | null = null): Ticket[] | Array<{ error: string }> {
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
