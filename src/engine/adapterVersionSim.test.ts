import { describe, expect, it } from 'vitest';
import { devSim } from './devDesktopSim';
import { VIGIL_VERSION } from '../../server/version.mjs';
import { CATALOG_REVISION } from '../../server/assistant-discovery.mjs';

describe('devSim adapter version simulation', () => {
  it('simulates matched, version_outdated, catalog_mismatch, server_outdated, and unknown states', async () => {
    await devSim.addStudyPeer();
    try {
      devSim.setAdapterVersionMode('matched');
      let status = await devSim.manageCompanions({ action: 'list' });
      expect(status.serverVersion).toBe(VIGIL_VERSION);
      expect(status.catalogRevision).toBe(CATALOG_REVISION);
      let study = status.active.find(p => p.id === 'study');
      expect(study?.adapterStatus).toBe('ok');
      expect(study?.upgradeAvailable).toBe(false);
      expect(study?.adapterUpgrade).toBeUndefined();

      devSim.setAdapterVersionMode('version_outdated');
      status = await devSim.manageCompanions({ action: 'list' });
      study = status.active.find(p => p.id === 'study');
      expect(study?.adapterStatus).toBe('adapter_outdated');
      expect(study?.upgradeAvailable).toBe(true);
      expect(study?.adapterUpgrade?.upgradeRequired).toBe(true);
      expect(study?.adapterUpgrade?.status).toBe('adapter_outdated');

      devSim.setAdapterVersionMode('catalog_mismatch');
      status = await devSim.manageCompanions({ action: 'list' });
      study = status.active.find(p => p.id === 'study');
      expect(study?.adapterStatus).toBe('catalog_mismatch');
      expect(study?.upgradeAvailable).toBe(true);
      expect(study?.adapterUpgrade?.upgradeRequired).toBe(true);

      devSim.setAdapterVersionMode('server_outdated');
      status = await devSim.manageCompanions({ action: 'list' });
      study = status.active.find(p => p.id === 'study');
      expect(study?.adapterStatus).toBe('server_outdated');
      expect(study?.upgradeAvailable).toBe(false);
      expect(study?.adapterUpgrade?.upgradeRequired).toBe(false);

      devSim.setAdapterVersionMode('unknown');
      status = await devSim.manageCompanions({ action: 'list' });
      study = status.active.find(p => p.id === 'study');
      expect(study?.adapterStatus).toBeUndefined();
      expect(study?.upgradeAvailable).toBeUndefined();
      expect(study?.adapterUpgrade).toBeUndefined();
    } finally {
      devSim.setAdapterVersionMode('matched');
    }
  });
});
