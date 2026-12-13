import { describe, expect, it } from 'vitest';
import { readCatalog, standardCodes } from '../../src/core/catalogValue.js';
import { knowledgeText } from '../../src/core/prompt.js';

const catalog = readCatalog(knowledgeText('wood'));

describe('standardCodes', () => {
  it.each([
    ['p o9 tray ki price', 'P-09 tray ki price'],
    ['P O9', 'P-09'],
    ['po9 chahiye', 'P-09 chahiye'],
    ['p-o9 aur k o5', 'P-09 aur K-05'],
    ['p09', 'P-09'],
    ['p9 ka rate', 'P-09 ka rate'],
    ['P 9 ka rate', 'P-09 ka rate'],
    ['p1o kitne ka', 'P-10 kitne ka'],
    ['k12 and D 15', 'K-12 and D 15'],
    ['P-09 x7', 'P-09 x7'],
  ])('writes a code the way the catalogue does: %s', (text, expected) => {
    expect(standardCodes(text, catalog)).toBe(expected);
  });

  it.each([
    'tray k 2 piece de do', // "k" = "ke"
    'mujhe d 2 trays',
    'shop 9, street 4',
    'P 9 pieces chahiye',
    '0300 1234567',
    'p 12x18 size',
    'P-50 available hai?', // not in the catalogue
    'p 100',
  ])('leaves anything else alone: %s', (text) => {
    expect(standardCodes(text, catalog)).toBe(text);
  });
});
