// Site fencing over @agentix-e/db-federation's CarriageFence.
//
// A carriage stamp names the home that produced a record and the epoch it was
// produced in. The fence refuses a stamp from another home and refuses a stale
// or unleased epoch, and promotion moves the home at a strictly higher epoch.
// The refusals are translated into this package's closed federation codes so a
// caller never has to know which storage primitive made the decision.

import {
  CarriageFence, CarriageNotHomeError,
} from '@agentix-e/db-federation';
import { FederationError, FEDERATION_ERRORS } from './errors.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const schema = (message, details = {}) => new FederationError(FEDERATION_ERRORS.SCHEMA, message, details);

function stampOf(input, label) {
  if (!isPlainObject(input)
    || typeof input.home !== 'string' || input.home.length === 0
    || !Number.isInteger(input.epoch) || input.epoch < 0) {
    throw schema(`${label} needs a non-empty home and a non-negative integer epoch`, { stamp: input });
  }
  return { home: input.home, epoch: input.epoch };
}

/** Create a home/epoch fence whose decisions come from db-federation. */
export function createSiteFence(options = {}) {
  if (!isPlainObject(options)) throw schema('site fence options must be an object');
  const { home, epoch } = options;
  if (typeof home !== 'string' || home.length === 0 || !Number.isInteger(epoch) || epoch < 0) {
    throw schema('site fence needs a non-empty home and a non-negative integer epoch', { home, epoch });
  }
  const carriage = new CarriageFence(home, epoch);
  const state = () => Object.freeze(carriage.state());

  return Object.freeze({
    admit(input) {
      const stamp = stampOf(input, 'carriage stamp');
      try {
        carriage.admits(stamp);
      } catch (error) {
        if (error instanceof CarriageNotHomeError) {
          throw new FederationError(FEDERATION_ERRORS.NOT_HOME,
            `stamp home ${stamp.home} does not hold the fence (${carriage.home})`, {
              home: stamp.home,
              expected: carriage.home,
              epoch: stamp.epoch,
              fenceEpoch: carriage.epoch,
            });
        }
        throw new FederationError(FEDERATION_ERRORS.EPOCH_FENCED,
          `stamp epoch ${stamp.epoch} does not match the fence epoch ${carriage.epoch}`, {
            epoch: stamp.epoch,
            maxEpoch: carriage.epoch,
            cause: error.code,
          });
      }
      return Object.freeze({ home: stamp.home, epoch: stamp.epoch });
    },

    promote(nextHome, nextEpoch) {
      const stamp = stampOf({ home: nextHome, epoch: nextEpoch }, 'promotion');
      if (stamp.home === carriage.home) {
        throw new FederationError(FEDERATION_ERRORS.PROMOTION, 'promotion needs a different home', {
          home: carriage.home,
          epoch: carriage.epoch,
        });
      }
      try {
        carriage.promote(stamp.home, stamp.epoch);
      } catch (error) {
        throw new FederationError(FEDERATION_ERRORS.PROMOTION, error.message, {
          home: stamp.home,
          epoch: stamp.epoch,
          currentHome: carriage.home,
          currentEpoch: carriage.epoch,
        });
      }
      return state();
    },

    state,
  });
}
