const normalize = (value = '') => value.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
const words = (value = '') => new Set(normalize(value).split(/\s+/).filter(word => word.length > 2));

function similarity(a, b) {
  const first = words(a), second = words(b);
  if (!first.size || !second.size) return 0;
  let intersection = 0;
  for (const word of first) if (second.has(word)) intersection++;
  return intersection / new Set([...first, ...second]).size;
}

function dateScore(a, b) {
  if (!a || !b) return 0;
  const distance = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  if (!Number.isFinite(distance)) return 0;
  const days = distance / 86400000;
  return days <= 1 ? 100 : days <= 3 ? 80 : days <= 7 ? 55 : days <= 30 ? 25 : 5;
}

export function scoreItems(lost, found) {
  const description = similarity(lost.description, found.description);
  const category = lost.category.toLowerCase() === found.category.toLowerCase() ? 1 : 0;
  const location = similarity(lost.location, found.location);
  const characteristics = similarity(lost.characteristics || '', found.characteristics || '');
  const date = dateScore(lost.event_date, found.event_date) / 100;
  const image = lost.image_path && found.image_path ? 0.45 : 0;

  const breakdown = {
    image: Math.round(image * 100),
    description: Math.round(description * 100),
    category: Math.round(category * 100),
    location: Math.round(location * 100),
    date: Math.round(date * 100),
    characteristics: Math.round(characteristics * 100)
  };
  const score = Math.round(image * 30 + description * 25 + category * 15 + location * 15 + date * 10 + characteristics * 5);
  return { score: Math.min(score, 99), breakdown };
}

export function matchStatus(score) {
  return score >= 85 ? 'High potential match' : score >= 65 ? 'Medium potential match' : 'Low-confidence match';
}

export async function generateQuestions(item) {
  const answers = JSON.parse(item.private_answers || '{}');
  const keyMap = {
    Electronics: 'What unique sticker, mark, or case detail is on the item?',
    'Wallets and purses': 'What is an approximate content inside the wallet or purse?',
    'ID cards': 'Which organisation or institution name is printed on the item?',
    'Books and notebooks': 'What name or phrase is written inside the item?',
    'Bags': 'What visible accessory or small item is attached to the bag?',
    Clothing: 'What size label or distinctive detail is present?',
    Jewellery: 'What engraving or distinctive detail is present?',
    Keys: 'What colour or type of keychain is attached?',
    Other: 'What private detail not visible in the public listing can you confirm?'
  };
  return [{ question: keyMap[item.category] || keyMap.Other, answerHint: answers.verification || '' }];
}
