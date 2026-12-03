#!/usr/bin/env node
import './env.ts';
import { HarnessCli } from './cli/HarnessCli.ts';

await new HarnessCli().main(process.argv.slice(2));
