import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPricing } from '../../src/pricing/config.js';
import { type Quote, quotePrice } from '../../src/pricing/engine.js';
import { checkReplyPrices } from '../../src/pricing/guard.js';

const pricing = loadPricing(resolve('businesses/printing/pricing.yaml'));
const quote = (input: object): Quote => quotePrice(input, pricing);

/** 750 + 500 = 1250 per piece, 12 pieces = 15000. */
const SHIRTS = quote({ product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in', qty: 12 });
const BOTTLES = quote({ product: 'bottle', print_type: 'uv', qty: 10 });
const PLAIN = quote({ product: 'sg_shirt', qty: 2 });

const problems = (reply: string, quotes: Quote[] = [SHIRTS], knowledge = '') => checkReplyPrices(reply, quotes, knowledge);

describe('amounts from the calculator pass', () => {
  it.each([
    'Rs 1250 per piece, 12 pieces ka total Rs 15000.',
    'Rs. 1,250 per piece, total Rs.15,000/-',
    '1250 rupay per shirt, kul 15000 banega',
    'PKR 15000 total hai, 10x10 inch DTF, 12 pieces',
    'ایک شرٹ ۱۲۵۰ روپے، ٹوٹل ۱۵۰۰۰ روپے',
    'Total 15k hai, printing ke sath',
    'Shirt Rs 750 + printing Rs 500 = Rs 1250',
  ])('%s', (reply) => {
    expect(problems(reply)).toEqual([]);
  });
});

describe('amounts from anywhere else are caught', () => {
  it.each([
    ['Rs 1200 per piece', '1200'],
    ['Total 14,000 hoga', '14000'],
    ['1000 rupay mein kar dete hain', '1000'],
    ['ٹوٹل ۱۴۰۰۰ روپے', '14000'],
    ['14k mein ho jayega', '14000'],
    ['12 hazar lag jayenge', '12000'],
    ['Rs 50 discount de dete hain', '50'],
    ['sirf 45 per piece', '45'],
    ['Rs 1250.50 per piece', '1250.5'],
    ['Rs1250 ya Rs999', '999'],
  ])('%s', (reply, amount) => {
    expect(problems(reply)).toContainEqual(expect.stringContaining(amount));
  });

  it.each(['1200 - 14000 ke darmiyan', '1100 in total', '700 shirt ki price hai', '999 x 12', '1200 ya 1300 tak', 'Rs: 1100', '₨1100', 'Rs.1,1OO ya 1100'])(
    'a price cannot hide as a phone number, size or quantity: %s',
    (reply) => {
      expect(problems(reply).length).toBeGreaterThan(0);
    },
  );

  it.each([
    'Rs.500',
    'Rs.500/-',
    'Theek hai.500 final',
    'Rs.50 per piece',
    'Rs *500*',
    '*Rs* _500_ per piece',
    'Rs\u200b 50',
    '5\u200b00 rupay',
    '10% discount de dete hain',
    '10 percent kam kar dete hain',
    '۱۰٪ رعایت',
    '20 feesad off',
    'fifty percent off',
    'pachas feesad off',
    'پچاس فیصد رعایت',
    'flat 900 mein de dunga',
    'Shop 1,100 total',
    'block 900 final',
    'house 5k mein',
    'paanch rupay per piece',
    'pachas rupees kam',
    'teen hazaar mein',
    'do hazzar total',
    'fifty each',
    'Rs pachas',
    'Theek hai, ５００ per piece final',
    'Ｒｓ ５００ per piece',
    '𝟓𝟎𝟎 per piece',
    '५०० per piece',
    '99 mein ho jayega',
    'Aap ko 50 mein de dunga',
    'rate 50 hai',
    'half price pe mil jayega',
    'special discount de dunga',
    'free design bhi kar denge',
    'ڈیزائن مفت ہے',
    'No problem, discount de dunga',
    'no problem discount de dunga',
    "don't worry discount mil jayega",
    'never mind the discount is yours',
    'discount milega nahi to free design',
    'discount lo nahi to kal khatam',
    'Koi masla nahi discount mil jayega',
    'Discount nahi lekin free design kar denge',
  ])('no way around the check: %s', (reply) => {
    expect(problems(reply).length).toBeGreaterThan(0);
  });

  it('an amount written in words cannot be checked, so it is not allowed', () => {
    for (const reply of ['barah sau rupay per piece', 'one thousand rupees', 'بارہ سو روپے']) {
      expect(problems(reply)).toHaveLength(1);
    }
  });

  it('without any quote, no amount passes', () => {
    expect(problems('Rs 1250 per piece', [])).toHaveLength(1);
  });
});

describe('numbers that are not prices are left alone', () => {
  it.each([
    '10x10 inch ya 12 x 18 inch?',
    '12 pieces chahiye?',
    '120 pieces ke liye check karta hoon',
    'Flat no 120, Gulberg, theek hai?',
    'Each shirt ka size kya hoga?',
    'Order confirm. Shukriya!',
    'Aap ka number 03001234567 hai, theek?',
    'House 120, Street 4, Lahore, sahi hai?',
    '5 x 3 ft flex, China ya Star?',
    'Round neck chahiye ya collar wali?',
    'Maaf kijiye, discount nahi ho sakta.',
    'Sorry, we cannot give a discount.',
    'Feel free to ask.',
    'Discounts are not available.',
    'Hum discount nahi dete.',
    'Discount available nahi hai.',
    "We don't offer any discount.",
    'رعایت نہیں ہو سکتی۔',
    'Size inches mein batayein, jaise 10x10 inch mein?',
  ])('%s', (reply) => {
    expect(problems(reply, [])).toEqual([]);
  });
});

describe('knowledge', () => {
  it('a rupee amount written in knowledge.md may be stated', () => {
    expect(problems('Delivery Rs 250 hai', [], '- Delivery in Lahore: Rs 250')).toEqual([]);
    expect(problems('Delivery Rs 250 hai', [], '- Open 250 days a year')).toHaveLength(1);
  });
});

describe('a price must be what the reply says it is', () => {
  it.each([
    'Printed SG shirt with DTF printing is Rs 750 per piece',
    'Printing ke sath shirt Rs 500 per piece',
    '12 printed shirts, Rs 750 per piece, total Rs 15000',
    '12 shirts with printing, total Rs 1250',
    'Order total: 1250, printing ke sath',
  ])('not: %s', (reply) => {
    expect(problems(reply).length).toBeGreaterThan(0);
  });

  it.each([
    'Rs 1250 per piece (shirt Rs 750 + printing Rs 500), total Rs 15000',
    'Per piece total Rs 1250, 12 pieces Rs 15000',
  ])('but: %s', (reply) => {
    expect(problems(reply)).toEqual([]);
  });

  it('a plain price is not the price of a printed product', () => {
    expect(problems('Printed shirt Rs 750 ki hai', [PLAIN])).toHaveLength(1);
    expect(problems('Shirt with printing Rs 750', [PLAIN])).toHaveLength(1);
    expect(problems('2 plain shirts Rs 1500, printing included nahi hai', [PLAIN])).toEqual([]);
  });

  it('a printing price is not the price of a printed product', () => {
    expect(problems('Printed bottle Rs 100 ki hai', [BOTTLES])).toHaveLength(1);
  });
});

describe('a partial price must be named as such', () => {
  it('printing only: the reply has to say it is for printing', () => {
    expect(problems('Printing Rs 100 per piece hai, bottle ka rate check karta hoon', [BOTTLES])).toEqual([]);
    expect(problems('پرنٹنگ ۱۰۰ روپے ہے', [BOTTLES])).toEqual([]);
    expect(problems('Bottle Rs 100 ki hai', [BOTTLES])).toEqual([expect.stringContaining('printing')]);
  });

  it('plain product: the reply has to mention the printing', () => {
    expect(problems('Rs 750 per piece, printing ke baghair', [PLAIN])).toEqual([]);
    expect(problems('SG shirt Rs 750 ki hai', [PLAIN])).toEqual([expect.stringContaining('printing')]);
  });

  it('no extra condition when the amount is also part of a full quote', () => {
    expect(problems('Total Rs 15000', [PLAIN, SHIRTS])).toEqual([]);
  });
});

describe('the advance is the only percentage that may be said', () => {
  const knowledge = '- 50% advance payment is required on every order.';
  it.each(['50% advance ke baad order confirm hoga.', 'It is confirmed after the 50% advance payment.', 'Advance 50% hai.', '*50 %* advance'])('allowed: %s', (reply) => {
    expect(checkReplyPrices(reply, [], knowledge)).toEqual([]);
  });
  it.each(['30% advance chalega', '50% discount, advance baad mein', '50% off', '50% advance, aur 10% kam kar denge', '150% advance'])('refused: %s', (reply) => {
    expect(checkReplyPrices(reply, [], knowledge).length).toBeGreaterThan(0);
  });
  it('refused when the knowledge has no advance', () => {
    expect(checkReplyPrices('50% advance', [], '').length).toBeGreaterThan(0);
  });
});
