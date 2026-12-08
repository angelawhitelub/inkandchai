const search = require('../../../public/js/book-search');
const FIELDS = 'slug,title,author,price_inr,original_price_inr,image_url,tags';
// Only normalised letters/numbers enter PostgREST filters, never raw user syntax.
function termsFor(raw) {
  // "and" is dropped: tokens() turns "&" into "and", and a title spelled with
  // "&" then never matched %and% ("Peer-e-Kamil & Aab-e-Hayat" combo, 8 Dec 2026).
  return search.tokens(raw).filter(w=>w.length>=2&&w!=='and').slice(0,8);
}
function pattern(term) {
  return ({cant:'can%t',dont:'don%t',wont:'won%t',its:'it%s',mans:'man%s'})[term] || term;
}
async function findCandidates(client, raw, catalogOnly=false) {
  const terms=termsFor(raw);if(!terms.length)return [];
  function base() {
    let q=client.from('custom_products').select(FIELDS).eq('is_active',true);
    if(catalogOnly)q=q.or('tags.ilike.%crossword-catalog%,tags.ilike.%99bookstores-catalog%');
    return q;
  }
  let exact=base();
  for(const term of terms)exact=exact.or(`title.ilike.%${pattern(term)}%,author.ilike.%${pattern(term)}%`);
  // Broader candidates support partial titles and misspellings. Relevance is
  // checked in JS, so matching a short fragment alone never becomes a result.
  // Both queries start together: run one after the other they cost two
  // database round trips per keystroke (0.5-1.7 s from the Worker, 4 Dec 2026).
  const fragments=[...new Set(terms.filter(w=>w.length>=3).flatMap(w=>[pattern(w),...(w.length>=5?[w.slice(0,3),w.slice(-3)]:[])]))];
  const broad=fragments.length?base().or(fragments.flatMap(w=>[`title.ilike.%${w}%`,`author.ilike.%${w}%`]).join(',')).limit(240):null;
  const [first,extra]=await Promise.all([exact.limit(240),broad||Promise.resolve(null)]);
  if(first.error)throw first.error;
  const rows=first.data||[];
  if(rows.length>=24||!extra)return rows;
  if(extra.error)throw extra.error;
  const seen=new Set(rows.map(r=>r.slug));
  for(const row of extra.data||[])if(!seen.has(row.slug)){seen.add(row.slug);rows.push(row);}
  return rows;
}
module.exports={findCandidates,termsFor};
