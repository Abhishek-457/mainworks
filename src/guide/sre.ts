import { COMMAND_NAME, PRODUCT_NAME } from '../model/product.js';

export default `An install's SRE keeps the factory healthy and escalates diagnosed ${PRODUCT_NAME} faults upstream. Use \`${COMMAND_NAME} sre report-fault TITLE DESCRIPTION [--reason TEXT]\` with an SRE-role identity to file one anonymised fault through the install's configured upstream peer: title, description and reason are redacted with \`redactUpstreamFault\` so repository names, paths, accounts and item keys never leave the install, and each fault is submitted once.`;
