import type { GuideLang } from '../guide/playbooks.js'

type L = GuideLang

export const ECOPY = {
  billStart: (lang: L) =>
    lang === 'te'
      ? 'కరెంట్ బిల్లు అర్థం చేసుకుందాం. బిల్లు ఫోటో పంపండి (స్పష్టంగా). లేదా యూనిట్లు, మొత్తం, నెల టైప్ చేయండి. అస్పష్ట సంఖ్యలు నేను ఊహించను.'
      : lang === 'hi'
        ? 'बिजली बिल समझते हैं। बिल की साफ़ फोटो भेजें। या यूनिट, कुल रकम और महीना टाइप करें। धुँधली संख्या मैं नहीं गढ़ूँगी।'
        : 'Let us understand your electricity bill. Send a clear photo of the bill, or type the units, total amount and billing month. I will not guess unclear numbers.',

  notABill: (lang: L) =>
    lang === 'te'
      ? 'ఇది కరెంట్ బిల్లు లాగా కనిపించడం లేదు. దయచేసి బిల్లు ఫోటో పంపండి.'
      : lang === 'hi'
        ? 'यह बिजली बिल नहीं लगता। कृपया बिल की फोटो भेजें।'
        : 'That does not look like an electricity bill. Please send a photo of your bill.',

  /** Unreadable bill photo — distinct from not-a-bill (manager §5). */
  unclearPhoto: (lang: L) =>
    lang === 'te'
      ? 'ఫోటో కొంచెం అస్పష్టంగా ఉంది, నంబర్లు చదవలేకపోతున్నాను. పగటిపూట వెలుతురులో, బిల్లు అంతా కనిపించేలా నిటారుగా మళ్లీ ఫోటో పంపండి. ఊహించి చెప్పను.'
      : lang === 'hi'
        ? 'फोटो थोड़ी धुँधली है, अंक नहीं पढ़ पा रही। दिन की रोशनी में, बिल पूरा दिखे और सीधा हो — फिर भेजें। अनुमान से नहीं लिखूँगी।'
        : 'The photo is a bit unclear and I cannot read the numbers. Please retake it upright in daylight so the whole bill is visible. I will not guess.',

  unclear: (lang: L, fields: string[]) =>
    lang === 'te'
      ? `కొన్ని అంకెలు స్పష్టంగా చదవలేకపోయాను (${fields.join(', ')}). ఫోటో మళ్లీ పంపండి లేదా సంఖ్య టైప్ చేయండి. నేను ఊహించను.`
      : lang === 'hi'
        ? `कुछ अंक साफ़ नहीं पढ़ सके (${fields.join(', ')})। फोटो फिर भेजें या संख्या टाइप करें। मैं अनुमान से नहीं लिखूँगी।`
        : `I could not read some numbers clearly (${fields.join(', ')}). Please send the photo again or type the number. I will not guess.`,

  differentService: (lang: L, existing: string, incoming: string) =>
    lang === 'te'
      ? `ఈ బిల్లు మీద సర్వీస్ నం ${incoming} చదివాను — మీ చరిత్ర ${existing} కి ఉంది. ఇది అదే కనెక్షన్ అయితే “Same connection” / “అదే కనెక్షన్” అని చెప్పండి. నిజంగా వేరు కనెక్షన్ అయితే “New connection history” అనండి. లేదా సరైన సర్వీస్ నంబర్ టైప్ చేయండి.`
      : lang === 'hi'
        ? `इस बिल पर सर्विस नं ${incoming} पढ़ा — आपका इतिहास ${existing} का है। वही कनेक्शन हो तो “Same connection” / “वही कनेक्शन” लिखें। सच में अलग हो तो “New connection history” लिखें। या सही सर्विस नंबर टाइप करें।`
        : `I read service ${incoming} on this bill, but your history is for ${existing}. If it is the same connection, reply “Same connection”. If it is truly a different connection, reply “New connection history”. Or type the correct service number from the bill.`,

  nearService: (lang: L, existing: string, incoming: string) =>
    lang === 'te'
      ? `సర్వీస్ నంబర్ కాస్త తేడాగా ఉంది — చరిత్ర ${existing}, ఈ బిల్లు ${incoming}. ఒక అంకె తేడా కావచ్చు. అదే కనెక్షన్ అయితే “Same connection” అనండి; వేరైతే “New connection history”; లేదా బిల్లు మీదున్న సరైన నంబర్ టైప్ చేయండి.`
      : lang === 'hi'
        ? `सर्विस नंबर थोड़ा अलग है — इतिहास ${existing}, इस बिल पर ${incoming}. एक अंक की गलती हो सकती है। वही कनेक्शन हो तो “Same connection”; अलग हो तो “New connection history”; या बिल वाला सही नंबर टाइप करें।`
        : `The service number is slightly different — history ${existing}, this bill ${incoming}. It may be a one-digit misread. Reply “Same connection” if it is the same account, “New connection history” if different, or type the correct number from the bill.`,

  correctedAck: (lang: L, field: string, value: string) =>
    lang === 'te'
      ? `సరిచేశాను — ${field}: ${value}. మిగతా వివరాలు అలాగే ఉన్నాయి.`
      : lang === 'hi'
        ? `सुधार दिया — ${field}: ${value}. बाकी विवरण वैसे ही हैं।`
        : `Updated — ${field}: ${value}. Everything else is unchanged.`,

  followUpHelp: (lang: L) =>
    lang === 'te'
      ? 'మీ బిల్లు ఇంకా నా దగ్గర ఉంది. “ఫిక్స్డ్ ఛార్జీ ఏంటి?”, “ఎందుకు ఎక్కువ?”, “పోలిక”, “తదుపరి బిల్లు అంచనా” అడగండి — లేదా మరో నెల బిల్లు పంపండి.'
      : lang === 'hi'
        ? 'आपका बिल अभी मेरे पास है। “फिक्स्ड चार्ज क्या है?”, “क्यों ज़्यादा?”, “तुलना”, “अगले बिल का अनुमान” पूछें — या अगला महीना बिल भेजें।'
        : 'I still have your bill. Ask “What is fixed charge?”, “Why is it high?”, “Compare months”, or “Estimate next bill” — or send another month’s bill photo.',

  doubtfulRead: (lang: L, clearBits: string, unclearBits: string) =>
    lang === 'te'
      ? `ఈ ఫోటో స్పష్టం కాదు / పక్కకి తిరిగి ఉండవచ్చు. స్పష్టంగా చదివింది: ${clearBits}. కానీ ఇవి స్పష్టం కావు — తప్పు నంబర్లు చెప్పను: ${unclearBits}. బిల్లు నిటారుగా మళ్లీ ఫోటో పంపండి, లేదా ఆ విలువలు టైప్ చేయండి.`
      : lang === 'hi'
        ? `फोटो साफ़ नहीं / टेढ़ी हो सकती है। साफ़ पढ़ा: ${clearBits}. ये स्पष्ट नहीं — गलत अंक नहीं दूँगी: ${unclearBits}. बिल सीधा करके फिर भेजें, या वे मान टाइप करें।`
        : `This photo may be sideways or unclear. I read clearly: ${clearBits}. I will not invent these unclear lines: ${unclearBits}. Please send an upright photo, or type those values.`,

  confirmPrompt: (lang: L) =>
    lang === 'te'
      ? 'సరియైతే సాధారణంగా చెప్పండి — “సరే”, “correct”, “explain చెయ్”. తప్పు ఉంటే “units 227 కాదు, 210” లాగా చెప్పండి.'
      : lang === 'hi'
        ? 'सही हो तो आम भाषा में लिखें — “हाँ”, “correct”, “समझाओ”। गलत हो तो “units 227 नहीं, 210” जैसे सुधारें।'
        : 'If this looks right, just say so in normal words — “yes”, “looks correct”, or “explain”. If something is wrong, say what to change — e.g. “units should be 210”.',

  confirmConnection: (lang: L) =>
    lang === 'te'
      ? 'సరియైతే “సరే / correct / explain” అని చెప్పండి. మార్చాలంటే లొకేషన్ / ఇల్లు-దుకాణం-వ్యవసాయం / kW మళ్లీ చెప్పండి.'
      : lang === 'hi'
        ? 'सही हो तो आम भाषा में “हाँ / correct / समझाओ” लिखें। बदलना हो तो लोकेशन / घर-दुकान-खेत / kW फिर बताएँ।'
        : 'If this looks right, say so in normal words — “yes”, “correct”, or “explain”. To change something, send the location, home/shop/farm, or kW again.',

  unsupportedLang: (lang: L) =>
    lang === 'te'
      ? 'నేను తెలుగు, ఇంగ్లీష్, హిందీలో సహాయం చేస్తాను. ఏ భాషలో కొనసాగాలో చెప్పండి.'
      : lang === 'hi'
        ? 'मैं तेलुगू, अंग्रेज़ी और हिंदी में मदद करती हूँ। किस भाषा में आगे बढ़ें?'
        : 'I can help in Telugu, English or Hindi. Which language should we use?',

  connectionStart: (lang: L) =>
    lang === 'te'
      ? 'కొత్త కరెంట్ కనెక్షన్ అంచనా. మీ లొకేషన్ షేర్ చేయండి (WhatsApp లొకేషన్ లేదా చిరునామా). ఇది సమాచారం మాత్రమే — భరోసా ఆఫీసుకు దరఖాస్తు పంపదు.'
      : lang === 'hi'
        ? 'नए बिजली कनेक्शन का अनुमान। अपना लोकेशन साझा करें (WhatsApp लोकेशन या पता)। यह केवल जानकारी है — भरोसा दफ़्तर में आवेदन नहीं भेजता।'
        : 'New electricity connection estimate. Share your location (WhatsApp pin or address). Bharosa only informs — it submits nothing to any office.',

  askType: (lang: L) =>
    lang === 'te'
      ? 'ఇల్లు, దుకాణం లేదా వ్యవసాయం — ఏది?'
      : lang === 'hi'
        ? 'घर, दुकान या खेत — कौन सा?'
        : 'Is this for a home, shop, or farm?',

  askLoad: (lang: L) =>
    lang === 'te'
      ? 'ఎంత పవర్ కావాలి (kW)? తెలియకపోతే మీరు వాడే పరికరాలు చెప్పండి — నేను సూచన ఇస్తాను.'
      : lang === 'hi'
        ? 'कितनी पावर चाहिए (kW)? पता न हो तो अपने उपकरण बताएँ — मैं सुझाव दूँगी।'
        : 'How much power do you need (kW)? If you are not sure, tell me which appliances you use and I will suggest a load.',

  outsideArea: (lang: L) =>
    lang === 'te'
      ? 'ఈ లొకేషన్ నా కవరేజ్ బయట ఉన్నట్టు ఉంది. మీ విద్యుత్ కార్యాలయంతో చూడండి. అంచనా ఇవ్వను.'
      : lang === 'hi'
        ? 'यह लोकेशन मेरे इलाके से बाहर लगता है। अपने बिजली कार्यालय से जाँचें। मैं अनुमान नहीं दूँगी।'
        : 'This location looks outside the area I cover. Please check with your electricity office. I will not give an estimate.',

  noLocation: (lang: L) =>
    lang === 'te'
      ? 'లొకేషన్ ఇంకా రాలేదు. WhatsApp లొకేషన్ షేర్ చేయండి లేదా చిరునామా టైప్ చేయండి.'
      : lang === 'hi'
        ? 'लोकेशन अभी नहीं मिला। WhatsApp लोकेशन भेजें या पता लिखें।'
        : 'I still need a location. Share a WhatsApp location pin or type the address.',

  noPoleData: (lang: L) =>
    lang === 'te'
      ? 'ఈ చోటుకు పోల్ డేటా నాదగ్గర లేదు. అంచనా ఖర్చు / పోల్ ఊహించను. ప్రక్రియ మరియు ఎవరిని సంప్రదించాలో చెబుతాను.'
      : lang === 'hi'
        ? 'इस जगह का पोल डेटा मेरे पास नहीं। पोल या लागत नहीं गढ़ूँगी। प्रक्रिया और संपर्क बताऊँगी।'
        : 'I do not have pole data for this place yet. I will not invent a pole or a cost. Here is what the process involves and who to contact.',

  notFinalPrice: (lang: L) =>
    lang === 'te'
      ? 'లేదు — ఇది అంతిమ ధర కాదు. తనిఖీ తర్వాత విద్యుత్ కార్యాలయం అధికారిక మొత్తం చెబుతుంది.'
      : lang === 'hi'
        ? 'नहीं — यह अंतिम कीमत नहीं। जाँच के बाद बिजली कार्यालय आधिकारिक राशि बताएगा।'
        : 'No. The electricity office gives the official amount after inspection.',

  cancel: (lang: L) =>
    lang === 'te'
      ? 'సరే, ఈ విద్యుత్ ఫ్లో ఆపేశాను. ఇంకో సహాయం కావాలంటే చెప్పండి.'
      : lang === 'hi'
        ? 'ठीक है, यह बिजली फ़्लो रोक दिया। और मदद चाहिए तो बताइए।'
        : 'Okay, I have stopped this electricity flow. Tell me if you need something else.',
} as const

export const BILL_ACTIONS = (lang: L) => [
  {
    id: 'correct',
    label: lang === 'te' ? 'సరియైంది — వివరించు' : lang === 'hi' ? 'सही है — समझाओ' : 'Looks correct — explain',
  },
  {
    id: 'fix',
    label: lang === 'te' ? 'ఏదో తప్పు ఉంది' : lang === 'hi' ? 'कुछ गलत है' : 'Something is wrong',
  },
  {
    id: 'why_high',
    label: lang === 'te' ? 'బిల్లు ఎందుకు ఎక్కువ?' : lang === 'hi' ? 'बिल क्यों ज़्यादा?' : 'Why is the bill high?',
  },
]

export const SERVICE_ACTIONS = (lang: L) => [
  {
    id: 'same_connection',
    label: lang === 'te' ? 'అదే కనెక్షన్' : lang === 'hi' ? 'वही कनेक्शन' : 'Same connection',
  },
  {
    id: 'new_connection_history',
    label: lang === 'te' ? 'కొత్త చరిత్ర' : lang === 'hi' ? 'नया इतिहास' : 'New connection history',
  },
]

export const CONNECTION_TYPE_ACTIONS = (lang: L) => [
  { id: 'home', label: lang === 'te' ? 'ఇల్లు' : lang === 'hi' ? 'घर' : 'Home' },
  { id: 'shop', label: lang === 'te' ? 'దుకాణం' : lang === 'hi' ? 'दुकान' : 'Shop' },
  { id: 'farm', label: lang === 'te' ? 'వ్యవసాయం' : lang === 'hi' ? 'खेत' : 'Farm' },
]
