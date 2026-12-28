/**
 * Author photo in "About the author" on selected bestsellers.
 *
 * Owner, 29 Dec 2026: "add author photo for select bestsellers on our website."
 *
 * Only photos we may use in a shop: Creative Commons BY / BY-SA or the Indian
 * government's open licence, all from Wikimedia Commons, each with its credit
 * line (the licences require it). They are cropped to the face, which the
 * credit says. No photo without a licence and a named photographer: that is
 * why e.g. Joe Dispenza and Mel Robbins have none yet.
 *
 * The Worker (withQtySelector) puts the photo into the page's author text, or
 * adds the block with `bio` where the page has none. Combos by several authors
 * are left out: one face would be wrong there.
 *
 * Same day: "add author images of newly created products also". Every other
 * book, new ones included, is matched by the author name on its page, so a book
 * added in the admin gets its photo without a change here. `also` holds other
 * spellings. `books` is only needed where the name on the page is missing,
 * shared or on a combo.
 *
 * Files: public/images/authors/<key>.webp, 240 x 240.
 */
'use strict';

const LICENCE_URL = {
  'CC BY-SA 4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
  'CC BY-SA 3.0': 'https://creativecommons.org/licenses/by-sa/3.0/',
  'CC BY-SA 2.0': 'https://creativecommons.org/licenses/by-sa/2.0/',
  'CC BY 4.0': 'https://creativecommons.org/licenses/by/4.0/',
  'CC BY 3.0': 'https://creativecommons.org/licenses/by/3.0/',
  'CC BY 2.0': 'https://creativecommons.org/licenses/by/2.0/',
  'GODL-India': 'https://data.gov.in/government-open-data-license-india',
};

const AUTHORS = {
  'ali-hazelwood': {
    name: 'Ali Hazelwood', by: 'Larry D. Moore', licence: 'CC BY 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Ali_Hazelwood_2025_Texas_Book_Festival.jpg',
    bio: 'Ali Hazelwood is a neuroscientist and the author of romance novels set among scientists, including The Love Hypothesis.',
    books: [
      'the-love-hypothesis-by-ali-hazelwood-32189',
    ],
  },
  'andrew-huberman': {
    name: 'Andrew Huberman', by: 'Jamesbrianbounds', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Andrew_D._Huberman,_Ph.D..jpg',
    bio: 'Andrew Huberman is an American neuroscientist at Stanford School of Medicine and the host of the Huberman Lab podcast.',
    books: [
      'protocols-an-operating-manual-for-the-human-body',
    ],
  },
  'anne-carson': {
    name: 'Anne Carson', by: 'Jay Dixit', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Anne_Carson,_poet,_at_the_2024_National_Book_Awards_finalist_reading_0_(cropped).jpg',
    bio: 'Anne Carson is a Canadian poet, essayist, translator and classicist.',
    books: [
      'autobiography-of-red-by-anne-carson-a-novel-in-verse-contemporary-literary-ficti',
      'anne-carson-set-of-4-books-combo-autobiography-of-red-eros-the-bittersweet-the-b',
      'the-beauty-of-the-husband-winner-of-nobel-prize-by-anne-carson',
      'eros-the-bittersweet-an-essay-by-anne-carson',
      'if-not-winterfragments-of-sappho-by-anne-carson',
      'glass-irony-and-god-new-directions-paperbook-by-anne-carson',
      'anne-carson-set-of-4-books-combo-autobiography-of-red-eros-the-bittersweet-the-2',
    ],
  },
  'arundhati-roy': {
    name: 'Arundhati Roy', by: 'Augustus Binu', licence: 'CC BY-SA 3.0',
    source: 'https://commons.wikimedia.org/wiki/File:Arundhati_Roy_W.jpg',
    bio: 'Arundhati Roy is an Indian novelist and essayist who won the Booker Prize in 1997 for The God of Small Things.',
    books: [
      'mother-mary-comes-to-me-29853',
      'the-god-of-small-things-22557',
      'mother-mary-comes-to-me-hindi-edition-arundhati-roy',
      'mother-mary-comes-to-me-god-of-small-things-combo-2',
      'the-ministry-of-utmost-happiness-66909',
    ],
  },
  'daniel-kahneman': {
    name: 'Daniel Kahneman', by: 'nrkbeta', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Daniel_Kahneman_(3283955327)_(cropped).jpg',
    bio: 'Daniel Kahneman (1934–2024) was an Israeli-American psychologist who received the 2002 Nobel Memorial Prize in Economic Sciences for work on judgement and decision-making.',
    books: [
      'thinking-fast-and-slow-hindi-ow-hi',
      'thinking-fast-slow-18077',
    ],
  },
  'david-goggins': {
    name: 'David Goggins', by: 'Paul Rudman', licence: 'CC BY-SA 3.0',
    source: 'https://commons.wikimedia.org/wiki/File:DavidGogginsMay08.jpg',
    bio: "David Goggins is a retired US Navy SEAL and ultramarathon runner, and the author of Can't Hurt Me and Never Finished.",
    books: [
      'can-t-hurt-me-paperback-96605',
      'david-goggins-combo-hindi-cant-hurt-me-never-finished',
      'can-t-hurt-me-hindi-me-hi',
      'can-t-hurt-me-hardcover-53629',
      'never-finished-unshackle-your-mind-and-win-the-war-with-52861',
      'never-finished-hindi-ed-hi',
      'cant-hurt-me-master-your-mind-and-defy-the-odds',
    ],
  },
  'devdutt-pattanaik': {
    name: 'Devdutt Pattanaik', by: 'Devdutt Pattanaik', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Devdutt_Pattanaik_02.jpg',
    bio: 'Devdutt Pattanaik is an Indian writer, illustrator and speaker on mythology.',
    books: [
      'itihasa-a-history-of-hindu-mythology-by-devdutt-pattanaik',
    ],
  },
  'elif-shafak': {
    name: 'Elif Shafak', by: 'JaceMerlyn', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Elif_%C5%9Eafak_at_Ed_Book_Fest_26_01.jpg',
    bio: 'Elif Shafak is a Turkish-British novelist whose books include The Forty Rules of Love, The Bastard of Istanbul and 10 Minutes 38 Seconds in This Strange World.',
    books: [
      'the-forty-rules-of-love-by-elif-shafak-25309',
      'the-bastard-of-istanbul-by-elif-shafak-17501',
    ],
  },
  'hanya-yanagihara': {
    name: 'Hanya Yanagihara', by: 'Ubud Writers & Readers Festival', licence: 'CC BY 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Image_Credit-_Wirasathya_Darmaja._Hanya_Yanagihara-_A_Little_Life._Neka_Museum._-_30675717626_(cropped).jpg',
    bio: 'Hanya Yanagihara is an American novelist and editor. A Little Life was shortlisted for the Man Booker Prize in 2015.',
    books: [
      'a-little-life-shortlisted-for-the-man-booker-prize-2015-59453',
      'a-little-life-2',
      'a-little-life-emotional-journey',
    ],
  },
  'herve-commere': {
    name: 'Hervé Commère', by: 'Librairie Mollat', licence: 'CC BY 3.0',
    source: 'https://commons.wikimedia.org/wiki/File:Herv%C3%A9_Comm%C3%A8re_(2018).jpg',
    bio: 'Hervé Commère is a French crime novelist.',
    books: [
      '21-days-of-fear-one-day-one-letter-by-herv-commre',
    ],
  },
  'james-clear': {
    name: 'James Clear', by: 'James Clear', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:James_Clear_in_2010.jpg',
    bio: 'James Clear is an American writer and speaker known for work on habits, decision-making and steady improvement, and the author of Atomic Habits.',
    books: [
      'atomic-habits-16989',
      'atomic-habits-an-easy-proven-way-to-build-good-habits-break-',
      'hindi-atomic-habits-33309',
    ],
  },
  'jeff-kinney': {
    name: 'Jeff Kinney', by: 'Politics and Prose Bookstore', licence: 'CC BY 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Jeff_Kinney_Book_Signing,_November_2011_(2).jpg',
    bio: 'Jeff Kinney is an American author and cartoonist, the creator of the Diary of a Wimpy Kid series.',
    books: [
      'diary-of-a-wimpy-kid-fight-or-flight-book-21-greg-heffleys-funniest-school-adven',
      'diary-of-a-wimpy-kid-combo-partypooper-book-20-fight-or-flight-book-21',
      'diary-of-a-wimpy-kid-box-set-green-14-books-84797',
      'diary-of-a-wimpy-kid-hot-mess-by-jeff-kinney-53117',
      'diary-of-a-wimpy-kid-the-deep-end-book-15-37437',
      'partypooper',
    ],
  },
  'josy-joseph': {
    name: 'Josy Joseph', by: 'Shanavas PN', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Josyjoseph.jpg',
    bio: 'Josy Joseph is an Indian investigative journalist and the author of A Feast of Vultures and The Silent Coup.',
    books: [
      'birth-of-a-nation-the-twenty-one-days-that-made-india',
    ],
  },
  'm-john-harrison': {
    name: 'M. John Harrison', by: 'Virtual Futures', licence: 'CC BY 3.0',
    source: 'https://commons.wikimedia.org/wiki/File:M._John_Harrison_-_Virtual_Futures_Salon_-_1h25m15s.jpg',
    bio: 'M. John Harrison is an English author and critic whose novels include Light and The Sunken Land Begins to Rise Again.',
    books: [
      'the-end-of-everything-visionary-and-brilliant-china-mieville-by-m-john-harrison',
    ],
  },
  'martin-kleppmann': {
    name: 'Martin Kleppmann', by: 'Plain Schwarz', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Berlin_Buzzwords_2014_-_Day_2_-_Martin_Kleppmann.jpg',
    bio: 'Martin Kleppmann is a computer scientist who works on distributed systems, and the author of Designing Data-Intensive Applications.',
    books: [
      'designing-data-intensive-applications-by-martin-kleppmann-2',
    ],
  },
  'mitch-albom': {
    name: 'Mitch Albom', by: 'Frypie', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Mitch_albom_9033227.jpg',
    bio: "Mitch Albom is an American author and journalist. Tuesdays with Morrie recounts visits to Morrie Schwartz, Albom's former professor.",
    books: [
      'tuesday-with-morrie-16669',
      'tuesdays-with-morrie-emotional-storytelling',
    ],
  },
  'paulo-coelho': {
    name: 'Paulo Coelho', by: 'Lula Oficial', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Paulo_Coelho,_June_2024.jpg',
    bio: 'Paulo Coelho is a Brazilian novelist and lyricist, best known for The Alchemist, first published in Portuguese in 1988.',
    books: [
      'alchemist-trending-87453',
      'eleven-minutes-25085',
    ],
  },
  'pope-francis': {
    name: 'Pope Francis', by: 'Korea.net / Jeon Han', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Pope_Francis_Korea_Haemi_Castle_19.jpg',
    bio: 'Pope Francis (1936–2025), born Jorge Mario Bergoglio in Buenos Aires, led the Catholic Church from 2013 to 2025.',
    books: [
      'the-private-diary-of-pope-francis',
    ],
  },
  'robert-greene': {
    name: 'Robert Greene', by: 'Author Robert Greene', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Robert_Greene_B%26W.jpg',
    bio: 'Robert Greene is an American author who writes about power, strategy and human behaviour. Books include The 48 Laws of Power, Mastery and The Laws of Human Nature.',
    books: [
      'the-law-of-the-sublime-by-robert-greene',
      'robert-greene-concise-boxset-5-books-49885',
      'shakti-ke-48-niyam-the-48-laws-of-power-hindi-28157',
      '48-laws-of-power-full-edition-43741',
      'the-laws-of-human-nature-44381',
      'mastery-94685',
      'full-edition-robert-greene-4-books-combo-88317',
      'the-48-laws-of-power-by-robert-greene',
      'the-art-of-seduction-full-edition-41725',
    ],
  },
  'robert-kiyosaki': {
    name: 'Robert Kiyosaki', also: ['Robert T. Kiyosaki'], by: 'Gage Skidmore', licence: 'CC BY-SA 2.0',
    source: 'https://commons.wikimedia.org/wiki/File:Robert_Kiyosaki_(53864555330)_(cropped).jpg',
    bio: 'Robert T. Kiyosaki is an American businessman and writer on personal finance, best known for Rich Dad Poor Dad, first published in 1997.',
    books: [
      'rich-dad-poor-dad-trending-88477',
      'hindi-rich-dad-poor-dad-80989',
    ],
  },
  'sanjay-kishan-kaul': {
    name: 'Sanjay Kishan Kaul', by: 'Supreme Court of India', licence: 'GODL-India',
    source: 'https://commons.wikimedia.org/wiki/File:Justice_Sanjay_Kishan_Kaul.jpg',
    bio: 'Justice Sanjay Kishan Kaul is a former judge of the Supreme Court of India.',
    books: [
      'without-fear-or-favour-by-sanjay-kishan-kaul',
    ],
  },
  'shiv-khera': {
    name: 'Shiv Khera', by: 'RajeevVerma.in', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:ShivKhera.jpg',
    bio: 'Shiv Khera is an Indian motivational speaker and author, best known for You Can Win.',
    books: [
      'hindi-you-can-win-by-shiv-khera-88413',
      'bechana-sikho-aur-safal-bano-by-shiv-khera',
    ],
  },
  'soli-sorabjee': {
    name: 'Soli Sorabjee', by: 'Government of India', licence: 'GODL-India',
    source: 'https://commons.wikimedia.org/wiki/File:Soli_Sorabjee_lecture_(cropped).jpg',
    bio: 'Soli J. Sorabjee (1930–2021) was an Indian jurist who served as Attorney General of India.',
    books: [
      'the-courtroom-genius-by-soli-j-sorabjee-arvind-datar-60349',
    ],
  },
  'terence-tao': {
    name: 'Terence Tao', by: 'Christopher Michel', licence: 'CC BY 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Terence_Tao_December_15_2026.jpg',
    bio: 'Terence Tao is an Australian-American mathematician who received the Fields Medal in 2006.',
    books: [
      'six-math-essentials-by-terence-tao',
    ],
  },
  'toshikazu-kawaguchi': {
    name: 'Toshikazu Kawaguchi', by: 'Serine Ben Brahim', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Toshikazu_Kawaguchi_(2).jpg',
    bio: 'Toshikazu Kawaguchi is a Japanese playwright and novelist. Before the Coffee Gets Cold began as a stage play.',
    books: [
      'before-the-coffee-gets-cold-a-novel-45885',
      'tales-from-the-cafe-by-toshikazu-kawaguchi-95485',
      'before-the-coffee-gets-cold-coffee-series-bk-1-reissue-emotional-connections',
      'before-the-coffee-gets-cold-set-paperback-toshikazu-kawaguch',
      'before-the-coffee-gets-cold-tales-from-the-cafe-2-in-1-bind-up-edition-emotional',
    ],
  },
  'umar-khalid': {
    name: 'Umar Khalid', by: 'Mukul Dube', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Umar_khalid_(cropped).jpg',
    bio: 'Umar Khalid is an Indian writer and activist whose doctoral research at Jawaharlal Nehru University, Delhi, was on the Adivasis of Singhbhum in Jharkhand.',
    books: [
      'fractured-communities-umar-khalid',
      'fractured-communities-by-umar-khalid-hindi-edition',
      'fractured-communities',
    ],
  },
  'umera-ahmed': {
    // The owner sent this picture (29 Dec 2026); Commons has the same one, 200 px,
    // uploaded in 2020 as the uploader's own work. Take it down if anyone objects.
    name: 'Umera Ahmed', also: ['Umera Ahmad', 'Umaira Ahmed'], by: 'Hadiya A Jabbar', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:Umera_Ahmed.jpg',
    bio: 'Umera Ahmed is a Pakistani novelist and screenwriter who writes in Urdu, best known for Peer-e-Kamil and its sequel Aab-e-Hayat.',
    books: [
      'peer-e-kamil-in-roman-english-by-umera-ahmad',
      'aab-e-hayat-novel-in-roman-urdu-roman-english-by-umera-ahmad',
      'peer-e-kamil-aab-e-hayat-by-umera-ahmed-roman-urdu-roman-english-edition-combo-o',
      'amarbail-by-umera-ahmed-roman-english-edition',
      'urdu-peer-e-kamil-58301',
      'urdu-aab-e-hayat-81661',
    ],
  },
  'yuval-noah-harari': {
    name: 'Yuval Noah Harari', by: 'Martin Kraft', licence: 'CC BY-SA 4.0',
    source: 'https://commons.wikimedia.org/wiki/File:MKr364751_Yuval_Noah_Harari_(Frankfurter_Buchmesse_2024).jpg',
    bio: 'Yuval Noah Harari is an Israeli historian and the author of Sapiens, Homo Deus, 21 Lessons for the 21st Century and Nexus.',
    books: [
      '21-lessons-for-the-21st-century-33949',
      'nexus-by-yuval-noah-harari-91069',
      'sapiens-a-brief-history-of-humankind',
      'yuval-noah-harari-box-set-sapiens-homo-deus-21-lessons--73405',
      'homo-deus-a-brief-history-of-tomorrow-by-yuval-noah-har-88829',
    ],
  },
};

const BY_SLUG = new Map();
for (const [key, a] of Object.entries(AUTHORS)) for (const s of a.books) BY_SLUG.set(s, key);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const nameKey = (s) => String(s || '').replace(/&#0?39;|&rsquo;|&apos;/g, "'").normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/^\s*by\s+/, '').replace(/^\s*(?:(?:dr|prof|professor|sir|justice|mr|mrs|ms)\b\.?\s+)+/, '')
  .replace(/[^a-z]+/g, ' ').trim();

const BY_NAME = new Map();
for (const [key, a] of Object.entries(AUTHORS)) for (const n of [a.name, ...(a.also || [])]) BY_NAME.set(nameKey(n), key);

/** The author by the name on the page. Two names, or a combo, match nobody. */
function keyByName(name, title) {
  if (!name || /[,;/|]|&(?!#0?39;|rsquo;|apos;)|\band\b/i.test(name) || /\+|\bcombo\b/i.test(title || '')) return '';
  return BY_NAME.get(nameKey(name)) || '';
}

/** The author of this product page, or null. */
function authorFor(slug, name, title) {
  const key = BY_SLUG.get(String(slug || '').toLowerCase()) || keyByName(name, title);
  return key ? { key, ...AUTHORS[key] } : null;
}

function photoHtml(slug, name, title) {
  const a = authorFor(slug, name, title);
  if (!a) return '';
  return `<img class="ic-author-photo" src="/images/authors/${a.key}.webp" alt="${esc(a.name)}" width="96" height="96" loading="lazy" decoding="async" `
    + 'style="float:left;width:96px;height:96px;margin:4px 18px 8px 0;border-radius:50%;object-fit:cover;">';
}

function creditHtml(slug, name, title) {
  const a = authorFor(slug, name, title);
  if (!a) return '';
  const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener nofollow" style="color:inherit;font-size:inherit !important;text-decoration:underline;">${esc(text)}</a>`;
  return `<small class="ic-author-credit" style="display:block;clear:both;padding-top:4px;font-size:11.5px !important;line-height:1.5;opacity:.7;">Photo: ${esc(a.by)} / ${link(a.source, 'Wikimedia Commons')}, ${link(LICENCE_URL[a.licence], a.licence)}, cropped</small>`;
}

/** The whole block, for a page without an author text. */
function blockHtml(slug, name, title) {
  const a = authorFor(slug, name, title);
  if (!a) return '';
  return `<div class="desc rich authorbio"><div class="label">About the author</div>${photoHtml(slug, name, title)}<p style="margin:0 0 .85rem;">${esc(a.bio)}</p>${creditHtml(slug, name, title)}</div>`;
}

module.exports = { AUTHORS, LICENCE_URL, authorFor, photoHtml, creditHtml, blockHtml };
