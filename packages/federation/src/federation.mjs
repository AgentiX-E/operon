// Federation edge: one home site, one read-only mirror site, a carrier flag.
//
// The edge ships immutable references from the home's log to the mirror in
// commit order. Reads come from the mirror projection: during a partition the
// mirror keeps serving with `degraded: true` while shipping is blocked.
// Promotion swaps roles only when the mirror has applied the committed prefix,
// and raises the epoch fence on the demoted home in the same step.

import { FederationError, FEDERATION_ERRORS } from './errors.mjs';
import { SITE_CONTRACT } from './site.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message, details = {}) => new FederationError(code, message, details);
const isSite = (value) => value !== null && typeof value === 'object'
  && SITE_CONTRACT.every((method) => typeof value[method] === 'function');

export function createFederation(options = {}) {
  if (!isPlainObject(options)) throw fail(FEDERATION_ERRORS.SCHEMA, 'federation options must be an object');
  const { home, mirror } = options;
  if (!isSite(home)) throw fail(FEDERATION_ERRORS.SCHEMA, 'home site is missing the site contract', { site: 'home' });
  if (!isSite(mirror)) throw fail(FEDERATION_ERRORS.SCHEMA, 'mirror site is missing the site contract', { site: 'mirror' });
  if (home.read().role !== 'home' || mirror.read().role !== 'mirror') {
    throw fail(FEDERATION_ERRORS.SCHEMA, 'federation requires a home site and a mirror site', {
      home: home.read().role,
      mirror: mirror.read().role,
    });
  }
  let primary = home;
  let secondary = mirror;
  let partitioned = false;

  const read = () => {
    const local = secondary.read();
    const leader = primary.read();
    return Object.freeze({
      role: local.role,
      epoch: leader.epoch,
      mirrorEpoch: local.epoch,
      maxEpoch: local.maxEpoch,
      lsn: local.lsn,
      watermark: local.lsn,
      homeLsn: leader.lsn,
      partitioned,
      degraded: partitioned,
    });
  };

  return Object.freeze({
    write(content) {
      return primary.append(content);
    },

    replicate() {
      const mirrorRead = secondary.read();
      if (partitioned) {
        return Object.freeze({
          transferred: 0,
          blocked: true,
          watermark: mirrorRead.lsn,
          homeLsn: primary.read().lsn,
        });
      }
      const pending = primary.entries().filter((entry) => entry.reference.lsn > mirrorRead.lsn);
      let transferred = 0;
      for (const entry of pending) {
        secondary.accept(entry.reference, entry.content);
        transferred += 1;
      }
      return Object.freeze({
        transferred,
        blocked: false,
        watermark: secondary.read().lsn,
        homeLsn: primary.read().lsn,
      });
    },

    setPartition(value) {
      if (typeof value !== 'boolean') throw fail(FEDERATION_ERRORS.SCHEMA, 'partition flag must be a boolean', { value });
      partitioned = value;
      return Object.freeze({ partitioned });
    },

    promote(nextEpoch) {
      const currentHome = primary.read();
      const currentMirror = secondary.read();
      if (!Number.isInteger(nextEpoch) || nextEpoch <= currentHome.epoch) {
        throw fail(FEDERATION_ERRORS.PROMOTION, `next epoch must be an integer above ${currentHome.epoch}`, {
          epoch: nextEpoch,
          current: currentHome.epoch,
        });
      }
      if (currentMirror.lsn !== currentHome.lsn) {
        throw fail(FEDERATION_ERRORS.PROMOTION, 'mirror has not applied the committed prefix', {
          homeLsn: currentHome.lsn,
          mirrorLsn: currentMirror.lsn,
        });
      }
      const previousHome = primary;
      const nextHome = secondary;
      nextHome.assumeHome(nextEpoch);
      previousHome.assumeMirror(nextEpoch);
      primary = nextHome;
      secondary = previousHome;
      return Object.freeze({ epoch: nextEpoch, lsn: primary.read().lsn });
    },

    read,
  });
}
