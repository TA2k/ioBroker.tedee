'use strict';

const { expect } = require('chai');
const { describeBleError } = require('./lib/bleError');

describe('bleError => describeBleError', () => {
  it('translates known error codes', () => {
    expect(describeBleError({ 'error-code': 3, 'error-description': 'BUSY' })).to.contain('busy');
    expect(describeBleError({ 'error-code': 8, 'error-description': 'NOT_CONFIGURED' })).to.contain('pull spring');
  });
  it('falls back to the description for unknown codes', () => {
    expect(describeBleError({ 'error-code': 99, 'error-description': 'Unknown' })).to.equal('Unknown');
    expect(describeBleError({ 'error-description': 'Invalid BLE response' })).to.equal('Invalid BLE response');
  });
  it('returns an empty text without usable body', () => {
    expect(describeBleError(undefined)).to.equal('');
    expect(describeBleError('')).to.equal('');
    expect(describeBleError({})).to.equal('');
  });
});
