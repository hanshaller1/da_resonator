/**
 * The app's interface as the window of the PHASE plugin. PHASE loads this script into a document of
 * its own (an iframe) and resolves window.phasefxHost with the host object.
 */
import { mountApp } from '../ui/app';
import { createHostEngine, type PhaseHost } from './hostEngine';

const host = await (window as unknown as { phasefxHost: Promise<PhaseHost> }).phasefxHost;
mountApp(document.getElementById('app')!, createHostEngine(host));
