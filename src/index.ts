// First, so LOG_LEVEL / LOG_FORMAT from .env are set before the logger is created.
import 'dotenv/config';
import { cmd } from './cmd/cmd.js';

cmd();
