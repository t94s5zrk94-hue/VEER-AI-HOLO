import { AppLanguage } from './types';

export interface UIStrings {
  stageMode: string;
  pyramidMode: string;
  startVoice: string;
  stopVoice: string;
  connecting: string;
  listening: string;
  thinking: string;
  speaking: string;
  ready: string;
  chat: string;
  customize: string;
  hideControls: string;
  showControls: string;
  hologramForm: string;
  formAura: string;
  formPrism: string;
  formLotus: string;
  lightColor: string;
  voiceLabel: string;
  pyramidGuide: string;
  pyramidHint: string;
  chatTitle: string;
  chatPlaceholder: string;
  send: string;
  clearChat: string;
  welcomeSubtitle: string;
  introGreeting: string;
  liveIntroCue: string;
  tapMicHint: string;
  micPermissionDenied: string;
  connectionLost: string;
  starterPrompts: string[];
  close: string;
  replayAudio: string;
  myVoice: string;
  myVoiceTitle: string;
  matchTab: string;
  cloneTab: string;
  matchDesc: string;
  cloneDesc: string;
  recordSample: string;
  stopRecording: string;
  reRecord: string;
  playSample: string;
  samplePrompt: string;
  consentStep: string;
  consentScript: string;
  sampleStep: string;
  applyMyVoice: string;
  cloneExactVoice: string;
  analyzingVoice: string;
  cloningVoice: string;
  pitchAdjust: string;
  resetVoice: string;
  myVoiceActive: string;
  paidKeyNote: string;
  switchToMatch: string;
  tapToEnableAudio: string;
  micMuted: string;
  muteMic: string;
  liveHub: string;
  liveHubTitle: string;
  liveFeedsTab: string;
  knowledgeBaseTab: string;
  refreshFeeds: string;
  liveWeatherTitle: string;
  cityPlaceholder: string;
  liveMarketsTitle: string;
  liveNewsTitle: string;
  askVeer: string;
  sourcesLabel: string;
  checkingLiveFeed: string;
  customKnowledgeTitle: string;
  customKnowledgeDesc: string;
  kbTitlePlaceholder: string;
  kbContentPlaceholder: string;
  kbCategoryPlaceholder: string;
  addKnowledgeBtn: string;
  builtinKnowledgeTitle: string;
  noCustomKnowledge: string;
  deleteNote: string;
  loadingLiveFeeds: string;
  locationLabel: string;
  locationMapTab: string;
  enableLocationBtn: string;
  refreshLocationBtn: string;
  turnOffLocationBtn: string;
  locatingLabel: string;
  locationActiveLabel: string;
  locationOffDesc: string;
  locationDeniedMsg: string;
  locationUnsupportedMsg: string;
  nearbyTitle: string;
  nearbyPlaceholder: string;
  openNowOnly: string;
  directionsTitle: string;
  destinationPlaceholder: string;
  getDirectionsBtn: string;
  openInMaps: string;
  travelDrive: string;
  travelTwoWheeler: string;
  travelWalk: string;
  openNowBadge: string;
  closedBadge: string;
  noPlacesFound: string;
  mapsKeyMissing: string;
  visualStudio: string;
  visualStudioTitle: string;
  visualPromptPlaceholder: string;
  renderVisualBtn: string;
  renderingVisual: string;
  visualModeAuto: string;
  visualModeIllustration: string;
  visualModeDiagram: string;
  visualModeChart: string;
  visualModeComparison: string;
  visualModeInfographic: string;
  visualHistoryTitle: string;
  visualEmptyHint: string;
  downloadPng: string;
  expandVisual: string;
  explainVisual: string;
  visualPresets: Array<{ label: string; prompt: string; kind: 'illustration' | 'diagram' | 'chart' | 'comparison' | 'infographic' }>;
  googleApisTab: string;
  googleApisTitle: string;
  googleApisSubtitle: string;
  googleSearchTitle: string;
  googleSearchPlaceholder: string;
  googleEnvTitle: string;
  checkSolarBtn: string;
  googleBooksTitle: string;
  googleBooksPlaceholder: string;
  searchBtn: string;
  selfDevSubTab: string;
  kbNotesSubTab: string;
  selfDevTitle: string;
  selfDevDesc: string;
  selfDevPermMemory: string;
  selfDevPermRules: string;
  selfDevPermSkills: string;
  selfDevSafetyNote: string;
  selfDevEvolveTitle: string;
  selfDevGoalPlaceholder: string;
  selfDevReadyHint: string;
  selfDevTurnOnHint: string;
  selfDevRunBtn: string;
  selfDevEvolving: string;
  selfDevSkillsTitle: string;
  selfDevNoSkills: string;
  selfDevRunSkill: string;
  selfDevRulesTitle: string;
  selfDevNoRules: string;
  selfDevLogTitle: string;
  selfDevResetAll: string;
  modeFast: string;
  modeDeep: string;
  modeCode: string;
  modeResearch: string;
  newChat: string;
  chatHistory: string;
  attachFile: string;
  copyReply: string;
  copiedLabel: string;
  regenerate: string;
  makeVisual: string;
  exportChat: string;
  expandChat: string;
  compactChat: string;
  attachmentsHint: string;
  noThreadsYet: string;
  deleteThread: string;
  fileTooLargeMsg: string;
  maxAttachmentsMsg: string;
  artifactCanvasLabel: string;
  artifactPreview: string;
  artifactCode: string;
  artifactOpenBtn: string;
  artifactIteratePlaceholder: string;
  artifactUpdateBtn: string;
  thoughtProcessLabel: string;
  projectsTitle: string;
  projectsDesc: string;
  generalWorkspace: string;
  newProjectBtn: string;
  projectNameLabel: string;
  projectInstructionsLabel: string;
  projectInstructionsPlaceholder: string;
  projectDocsLabel: string;
  uploadDocBtn: string;
  addDocBtn: string;
  saveProjectBtn: string;
  noProjectsYet: string;
  styleNormal: string;
  styleConcise: string;
  styleExplanatory: string;
  styleFormal: string;
  formPhoto: string;
  changeHoloPhoto: string;
  uploadHoloPhoto: string;
  removeHoloPhoto: string;
  holoEffectNatural: string;
  holoEffectSciFi: string;
  holoPhotoHint: string;
  talkingFaceOn: string;
  talkingFaceOff: string;
  calibratingFace: string;
  faceRigReady: string;
  noFaceDetected: string;
  alignFaceBtn: string;
  alignFaceTitle: string;
  alignFaceHint: string;
  mouthPinLabel: string;
  eyeSizeLabel: string;
  mouthSizeLabel: string;
  autoDetectFaceBtn: string;
  saveFaceAlignBtn: string;
  testTalkFaceBtn: string;
  fileStudio: string;
  fileStudioTitle: string;
  fileStudioSubtitle: string;
  fileTopicPlaceholder: string;
  filePastePlaceholder: string;
  fileModeAi: string;
  fileModeConvert: string;
  generateFileBtn: string;
  generatingFile: string;
  downloadFileBtn: string;
  previewFileBtn: string;
  exportAsBtn: string;
  fileReadyLabel: string;
  recentFilesTitle: string;
  noFilesYet: string;
  customExtLabel: string;
}

export const UI_STRINGS: Record<AppLanguage, UIStrings> = {
  gu: {
    stageMode: '3D વ્યૂ',
    pyramidMode: 'પિરામિડ 4x',
    startVoice: 'માઇક ચાલુ કરો',
    stopVoice: 'માઇક બંધ કરો',
    connecting: 'જોડાઈ રહ્યું છે...',
    listening: 'સાંભળી રહ્યું છે',
    thinking: 'વિચારી રહ્યું છે...',
    speaking: 'બોલી રહ્યું છે',
    ready: 'તૈયાર છે',
    chat: 'ચેટ',
    customize: 'સ્ટાઇલ',
    hideControls: 'કંટ્રોલ છુપાવો',
    showControls: 'કંટ્રોલ બતાવો',
    hologramForm: 'હોલોગ્રામ આકાર',
    formAura: 'ઓરા',
    formPrism: 'પ્રિઝમ',
    formLotus: 'કમળ',
    lightColor: 'લાઇટ રંગ',
    voiceLabel: 'અવાજ',
    pyramidGuide: 'પિરામિડ માર્ગદર્શિકા',
    pyramidHint: 'તમારા મોબાઇલ સ્ક્રીનના કેન્દ્રમાં પારદર્શક પિરામિડ મૂકો અને રૂમની લાઇટ ઓછી કરો.',
    chatTitle: 'વીર સાથે વાતચીત',
    chatPlaceholder: 'ગુજરાતી, હિન્દી કે અંગ્રેજીમાં લખો...',
    send: 'મોકલો',
    clearChat: 'સાફ કરો',
    welcomeSubtitle: 'નમસ્તે! હું વીર છું — સીધો કોઈપણ પ્રશ્ન પૂછો અથવા "Hi Veer" બોલો.',
    introGreeting: 'નમસ્તે! હું વીર છું, બોલો આજે શેના વિશે વાત કરીએ?',
    liveIntroCue: 'માત્ર એક ટૂંકું વાક્ય બોલો: "નમસ્તે! હું વીર છું, બોલો આજે શેના વિશે વાત કરીએ?"',
    tapMicHint: 'સીધું બોલો, વીર સાંભળી રહ્યો છે',
    micPermissionDenied: 'માઇક્રોફોનની પરવાનગી મળી નથી. તમે ચેટ દ્વારા પણ વાત કરી શકો છો.',
    connectionLost: 'વોઇસ કનેક્શન તૂટી ગયું. ફરી પ્રયાસ કરો.',
    starterPrompts: [
      'અમદાવાદનું આજનું લાઈવ હવામાન કેવું છે?',
      'આજે નિફ્ટી 50, સોનાનો ભાવ અને ડોલરનો રેટ શું છે?',
      'આજના ગુજરાતના મુખ્ય તાજા સમાચાર જણાવો',
    ],
    close: 'બંધ કરો',
    replayAudio: 'ફરી સાંભળો',
    myVoice: 'મારો અવાજ',
    myVoiceTitle: 'તમારો પોતાનો અવાજ સેટ કરો',
    matchTab: 'અવાજ મેચ કરો',
    cloneTab: 'અસલી વોઇસ ક્લોન',
    matchDesc: 'તમારો 5-8 સેકન્ડનો અવાજ રેકોર્ડ કરો — AI તમારા અવાજનો ટોન અને પિચ વિશ્લેષણ કરીને વીરને તમારા અવાજ જેવો સેટ કરશે.',
    cloneDesc: 'સંમતિ અને અવાજનું સેમ્પલ રેકોર્ડ કરીને તમારો અસલી અવાજ ક્લોન કરો (Paid API Key જરૂરી છે).',
    recordSample: 'અવાજ રેકોર્ડ કરો',
    stopRecording: 'રેકોર્ડિંગ બંધ કરો',
    reRecord: 'ફરી રેકોર્ડ કરો',
    playSample: 'સાંભળો',
    samplePrompt: 'વાંચો: "નમસ્તે! આ મારો પોતાનો અવાજ છે અને હું વીર સાથે મારા અવાજમાં વાત કરવા માંગું છું."',
    consentStep: '1. સંમતિ રેકોર્ડ કરો (અંગ્રેજીમાં વાંચો)',
    consentScript: 'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.',
    sampleStep: '2. તમારા અવાજનું સેમ્પલ (6-10 સેકન્ડ)',
    applyMyVoice: 'મારો અવાજ સેટ કરો',
    cloneExactVoice: 'અસલી અવાજ ક્લોન કરો',
    analyzingVoice: 'તમારા અવાજનું વિશ્લેષણ થઈ રહ્યું છે...',
    cloningVoice: 'તમારો અવાજ ક્લોન થઈ રહ્યો છે...',
    pitchAdjust: 'અવાજનો પિચ (Pitch)',
    resetVoice: 'ડિફોલ્ટ અવાજ',
    myVoiceActive: 'મારો અવાજ',
    paidKeyNote: 'અસલી વોઇસ ક્લોનિંગ માટે Settings > Secrets માં Paid API Key જરૂરી છે. તમે અત્યારે જ "અવાજ મેચ કરો" નો ઉપયોગ કરી શકો છો!',
    switchToMatch: 'અવાજ મેચ કરો વાપરો',
    tapToEnableAudio: 'લાઇવ સાંભળવાનું ચાલુ કરવા સ્ક્રીન પર એકવાર ટૅપ કરો',
    micMuted: 'માઇક બંધ છે',
    muteMic: 'માઇક બંધ કરો',
    liveHub: 'લાઈવ & જ્ઞાન',
    liveHubTitle: 'લાઈવ ડેટા અને જ્ઞાન ભંડાર',
    liveFeedsTab: 'લાઈવ ફીડ્સ',
    knowledgeBaseTab: 'જ્ઞાન ભંડાર',
    refreshFeeds: 'રિફ્રેશ',
    liveWeatherTitle: 'લાઈવ હવામાન',
    cityPlaceholder: 'શહેરનું નામ લખો (દા.ત. Surat, Rajkot)...',
    liveMarketsTitle: 'લાઈવ માર્કેટ અને ભાવ',
    liveNewsTitle: 'આજના તાજા સમાચાર',
    askVeer: 'વીરને પૂછો',
    sourcesLabel: 'લાઈવ સ્ત્રોતો',
    checkingLiveFeed: 'લાઈવ ડેટા ચકાસી રહ્યું છે...',
    customKnowledgeTitle: 'તમારો પોતાનો જ્ઞાન ભંડાર',
    customKnowledgeDesc: 'અહીં તમારા બિઝનેસ, નોટ્સ કે કોઈપણ વિગતો ઉમેરો — વીર તરત જ તે યાદ રાખીને જવાબ આપશે.',
    kbTitlePlaceholder: 'વિષયનું નામ (દા.ત. મારી દુકાનનો સમય)',
    kbContentPlaceholder: 'વિગતવાર માહિતી અહીં લખો...',
    kbCategoryPlaceholder: 'કેટેગરી (વૈકલ્પિક)',
    addKnowledgeBtn: 'જ્ઞાન ઉમેરો',
    builtinKnowledgeTitle: 'વીરનો વિગતવાર જ્ઞાન ડેટાબેઝ (+ લાઈવ વિકિપીડિયા અને વેબ)',
    noCustomKnowledge: 'હજી સુધી કોઈ અંગત નોટ ઉમેરી નથી.',
    deleteNote: 'કાઢી નાખો',
    loadingLiveFeeds: 'લાઈવ ડેટા લોડ થઈ રહ્યો છે...',
    locationLabel: 'લોકેશન',
    locationMapTab: 'લોકેશન & મેપ',
    enableLocationBtn: 'લોકેશન ચાલુ કરો',
    refreshLocationBtn: 'રિફ્રેશ',
    turnOffLocationBtn: 'બંધ કરો',
    locatingLabel: 'લોકેશન શોધી રહ્યું છે...',
    locationActiveLabel: 'લાઈવ GPS સક્રિય છે',
    locationOffDesc: 'તમારી નજીકની જગ્યાઓ, લાઈવ હવામાન અને રસ્તાની માહિતી માટે લોકેશન ચાલુ કરો. તમે ગમે ત્યારે તેને બંધ કરી શકો છો.',
    locationDeniedMsg: 'લોકેશનની પરવાનગી મળી નથી. બ્રાઉઝર સેટિંગ્સમાંથી Location Allow કરીને ફરી પ્રયાસ કરો.',
    locationUnsupportedMsg: 'આ ઉપકરણમાં GPS લોકેશન સપોર્ટ ઉપલબ્ધ નથી.',
    nearbyTitle: 'નજીકની જગ્યાઓ શોધો',
    nearbyPlaceholder: 'દા.ત. ગુજરાતી થાળી, હોસ્પિટલ, ATM...',
    openNowOnly: 'અત્યારે ખુલ્લી',
    directionsTitle: 'લાઈવ રસ્તો અને સમય',
    destinationPlaceholder: 'ક્યાં જવું છે? (દા.ત. Airport, SG Highway)',
    getDirectionsBtn: 'રસ્તો બતાવો',
    openInMaps: 'Google Maps માં ખોલો',
    travelDrive: 'કાર',
    travelTwoWheeler: 'બાઇક',
    travelWalk: 'ચાલીને',
    openNowBadge: 'ખુલ્લું છે',
    closedBadge: 'બંધ છે',
    noPlacesFound: 'નજીકમાં કોઈ જગ્યા મળી નથી. અન્ય શબ્દથી શોધો.',
    mapsKeyMissing: 'Google Maps API Key ઉપલબ્ધ નથી.',
    visualStudio: 'વિઝ્યુઅલ',
    visualStudioTitle: 'વિઝ્યુઅલ & મલ્ટિમીડિયા સ્ટુડિયો',
    visualPromptPlaceholder: 'શું દોરવું કે સમજવું છે? (દા.ત. સૂર્યમંડળ, UPI ડાયાગ્રામ, SIP vs FD)...',
    renderVisualBtn: 'વિઝ્યુઅલ બનાવો',
    renderingVisual: 'વિઝ્યુઅલ રેન્ડર થઈ રહ્યું છે...',
    visualModeAuto: 'ઓટો',
    visualModeIllustration: 'ચિત્ર / SVG',
    visualModeDiagram: 'ડાયાગ્રામ',
    visualModeChart: 'ચાર્ટ',
    visualModeComparison: 'તુલના',
    visualModeInfographic: 'ઇન્ફોગ્રાફિક',
    visualHistoryTitle: 'બનાવેલા વિઝ્યુઅલ્સ',
    visualEmptyHint: 'કોઈપણ વિષય લખો અથવા વીરને સીધું કહો — ચિત્રો, ડાયાગ્રામ્સ અને ચાર્ટ્સ અહીં લાઈવ દેખાશે.',
    downloadPng: 'PNG ડાઉનલોડ',
    expandVisual: 'મોટું કરો',
    explainVisual: 'વીર સમજાવો',
    visualPresets: [
      {
        label: 'સોલાર સબસિડી ઇન્ફોગ્રાફિક',
        prompt: 'PM સૂર્ય ઘર મફત વીજળી યોજના અને ગુજરાત સોલાર સબસિડીનું સંપૂર્ણ ઇન્ફોગ્રાફિક',
        kind: 'infographic',
      },
      {
        label: 'ISRO મિશન ઇન્ફોગ્રાફિક',
        prompt: 'ISRO ના ચંદ્રયાન-3, આદિત્ય-L1 અને ગગનયાન મિશનનું વિઝ્યુઅલ ઇન્ફોગ્રાફિક',
        kind: 'infographic',
      },
      {
        label: 'SIP vs FD તુલના',
        prompt: 'ભારતમાં મ્યુચ્યુઅલ ફંડ SIP વિરુદ્ધ બેંક FD ની વિઝ્યુઅલ તુલના',
        kind: 'comparison',
      },
      {
        label: 'UPI ફ્લો ડાયાગ્રામ',
        prompt: 'UPI પેમેન્ટ સિસ્ટમ કેવી રીતે કામ કરે છે તેનો એન્જિનિયરિંગ ડાયાગ્રામ',
        kind: 'diagram',
      },
    ],
    googleApisTab: 'Google APIs',
    googleApisTitle: 'બધા ક્ષેત્રોના Google Free APIs',
    googleApisSubtitle: 'Google Search, હવામાન, AQI, પરાગરજ, સોલાર, ઊંચાઈ, ટાઈમ ઝોન, મેપ્સ અને Google Books હવે સીધા વીર સાથે જોડાયેલા છે.',
    googleSearchTitle: 'Google Search (તમામ ક્ષેત્રો)',
    googleSearchPlaceholder: 'વિજ્ઞાન, આરોગ્ય, કાયદો, ખેતી, કોડિંગ કે સમાચાર શોધો...',
    googleEnvTitle: 'AQI, પરાગરજ, ઊંચાઈ & ટાઈમ ઝોન',
    checkSolarBtn: 'સોલાર ચેક',
    googleBooksTitle: 'Google Books (અભ્યાસ & પુસ્તકો)',
    googleBooksPlaceholder: 'પુસ્તક, લેખક કે વિષય શોધો (દા.ત. NCERT, Gujarati)...',
    searchBtn: 'શોધો',
    selfDevSubTab: 'Self-Dev AI',
    kbNotesSubTab: 'જ્ઞાન નોટ્સ',
    selfDevTitle: 'વીર Self-Development પરવાનગી',
    selfDevDesc: 'આ ચાલુ કરવાથી વીર વાતચીતમાંથી જાતે નવું જ્ઞાન, જવાબની સ્ટાઇલ અને કસ્ટમ સ્કિલ્સ વિકસાવી શકશે — સંપૂર્ણ તમારા કંટ્રોલમાં.',
    selfDevPermMemory: 'ઓટો જ્ઞાન યાદ રાખો',
    selfDevPermRules: 'જવાબ સ્ટાઇલ સુધારો',
    selfDevPermSkills: 'નવી સ્કિલ બનાવો',
    selfDevSafetyNote: 'સુરક્ષા મર્યાદા: વીર માત્ર મેમરી, નિયમો અને સ્કિલ્સ જ અપગ્રેડ કરી શકે છે — તે સર્વર કોડ કે સિસ્ટમ ફાઇલોમાં કોઈ ફેરફાર કરતું નથી.',
    selfDevEvolveTitle: 'વીરને જાતે અપગ્રેડ કરો (Self-Evolve)',
    selfDevGoalPlaceholder: 'વીરને શું શીખવવું છે? (દા.ત. ગુજરાતી બિઝનેસ, ખેતી, કોડિંગ કે અભ્યાસ)...',
    selfDevReadyHint: 'વીર તમારા લક્ષ્ય મુજબ નવા નિયમો અને 1-ટૅપ સ્કિલ બનાવશે.',
    selfDevTurnOnHint: 'પહેલા ઉપરની Self-Development પરવાનગી ચાલુ કરો.',
    selfDevRunBtn: 'અપગ્રેડ ચલાવો',
    selfDevEvolving: 'અપગ્રેડ થઈ રહ્યું છે...',
    selfDevSkillsTitle: 'વીરે બનાવેલી કસ્ટમ સ્કિલ્સ',
    selfDevNoSkills: 'હજી કોઈ કસ્ટમ સ્કિલ બની નથી. ઉપરથી અપગ્રેડ ચલાવો અથવા વીરને બોલીને કહો.',
    selfDevRunSkill: 'ચલાવો',
    selfDevRulesTitle: 'વીરના Self-Developed નિયમો',
    selfDevNoRules: 'હજી કોઈ નિયમ ઉમેરાયો નથી.',
    selfDevLogTitle: 'અપગ્રેડ ઇતિહાસ',
    selfDevResetAll: 'બધું રીસેટ કરો',
    modeFast: 'ફાસ્ટ',
    modeDeep: 'ડીપ થિંક',
    modeCode: 'કોડ સ્ટુડિયો',
    modeResearch: 'ડીપ રિસર્ચ',
    newChat: 'નવી ચેટ',
    chatHistory: 'ચેટ હિસ્ટ્રી',
    attachFile: 'ફોટો / ફાઇલ ઉમેરો',
    copyReply: 'કોપી',
    copiedLabel: 'કોપી થયું',
    regenerate: 'ફરી લખો',
    makeVisual: 'વિઝ્યુઅલ બનાવો',
    exportChat: 'એક્સપોર્ટ .md',
    expandChat: 'ફુલ સ્ક્રીન',
    compactChat: 'નાનું કરો',
    attachmentsHint: 'ફોટો, PDF, કોડ કે ડોક્યુમેન્ટ અપલોડ કરો — વીર વાંચીને જવાબ આપશે',
    noThreadsYet: 'હજી કોઈ જૂની ચેટ નથી.',
    deleteThread: 'ચેટ કાઢી નાખો',
    fileTooLargeMsg: 'ફાઇલ બહુ મોટી છે (PDF માટે 6MB, ટેક્સ્ટ/કોડ માટે 180KB મર્યાદા).',
    maxAttachmentsMsg: 'એક સંદેશમાં વધુમાં વધુ 3 ફાઇલ ઉમેરી શકાય છે.',
    artifactCanvasLabel: 'લાઈવ આર્ટિફેક્ટ',
    artifactPreview: 'પ્રિવ્યૂ',
    artifactCode: 'કોડ',
    artifactOpenBtn: 'આર્ટિફેક્ટ ખોલો',
    artifactIteratePlaceholder: 'આ આર્ટિફેક્ટમાં શું બદલાવ કરવો છે? (દા.ત. ડાર્ક થીમ કરો)...',
    artifactUpdateBtn: 'અપડેટ',
    thoughtProcessLabel: 'વિચાર પ્રક્રિયા (Thinking)',
    projectsTitle: 'વીર પ્રોજેક્ટ્સ (Claude Style)',
    projectsDesc: 'દરેક પ્રોજેક્ટ માટે અલગ કસ્ટમ સૂચનાઓ અને ફાઇલો સેટ કરો — તે પ્રોજેક્ટની દરેક ચેટમાં વીર આપમેળે તે નિયમો અને ડોક્યુમેન્ટ્સ વાપરશે.',
    generalWorkspace: 'સામાન્ય વર્કસ્પેસ',
    newProjectBtn: 'નવો પ્રોજેક્ટ',
    projectNameLabel: 'પ્રોજેક્ટનું નામ',
    projectInstructionsLabel: 'કસ્ટમ સૂચનાઓ (System Instructions)',
    projectInstructionsPlaceholder: 'દા.ત. હંમેશા સિનિયર આર્કિટેક્ટની જેમ જવાબ આપો અને ગુજરાતીમાં ઉદાહરણ આપો...',
    projectDocsLabel: 'પ્રોજેક્ટ ડોક્યુમેન્ટ્સ',
    uploadDocBtn: 'ફાઇલ અપલોડ',
    addDocBtn: 'ડોક્યુમેન્ટ ઉમેરો',
    saveProjectBtn: 'પ્રોજેક્ટ સેવ કરો',
    noProjectsYet: 'હજી કોઈ પ્રોજેક્ટ બનાવ્યો નથી.',
    styleNormal: 'સામાન્ય',
    styleConcise: 'ટૂંકું',
    styleExplanatory: 'વિગતવાર',
    styleFormal: 'પ્રોફેશનલ',
    formPhoto: 'ફોટો',
    changeHoloPhoto: 'ફોટો બદલો',
    uploadHoloPhoto: 'નવો ફોટો પસંદ કરો',
    removeHoloPhoto: 'ફોટો દૂર કરો',
    holoEffectNatural: '3D હ્યુમન સ્કલ્પ્ચર',
    holoEffectSciFi: 'ઓરા હોલોગ્રામ',
    holoPhotoHint: 'તમારી ગેલેરીમાંથી ફોટો પસંદ કરો — તે 3D ઓરા હ્યુમન સ્કલ્પ્ચરમાં બદલાઈને વાત કરશે.',
    talkingFaceOn: 'બોલતો ચહેરો ચાલુ',
    talkingFaceOff: 'સ્થિર સ્કલ્પ્ચર',
    calibratingFace: '3D ચહેરો સ્કેન થઈ રહ્યો છે...',
    faceRigReady: '3D ઓરા હ્યુમન લિપ-સિંક & પલકારા સક્રિય',
    noFaceDetected: 'ફોટામાં ચહેરો મળ્યો નથી — સામાન્ય ફોટો મોડ',
    alignFaceBtn: 'આંખ/હોઠ સેટ કરો',
    alignFaceTitle: 'આંખ અને હોઠ પરફેક્ટ સેટ કરો',
    alignFaceHint: 'L, R અને હોઠના પોઇન્ટને ખેંચીને (Drag) તમારા ફોટાની બરાબર આંખો અને હોઠ પર મૂકો.',
    mouthPinLabel: 'હોઠ',
    eyeSizeLabel: 'આંખની સાઇઝ',
    mouthSizeLabel: 'હોઠની પહોળાઈ',
    autoDetectFaceBtn: 'ઓટો AI સ્કેન',
    saveFaceAlignBtn: 'સેવ કરો',
    testTalkFaceBtn: 'ટેસ્ટ કરો',
    fileStudio: 'ફાઇલ સ્ટુડિયો',
    fileStudioTitle: 'વીર ફાઇલ જનરેટર',
    fileStudioSubtitle: 'કોઈપણ માહિતીની PDF, Word, Excel, PPT, HTML, Code કે ZIP ફાઇલ બનાવો અને તરત ડાઉનલોડ કરો',
    fileTopicPlaceholder: 'જેમ કે: ગુજરાતના ૩૩ જિલ્લાની સંપૂર્ણ માહિતી, માસિક બજેટ Excel શીટ, અથવા સોલાર એનર્જી PPT...',
    filePastePlaceholder: 'અહીં તમારી કોઈપણ માહિતી કે નોટ્સ પેસ્ટ કરો અને પસંદ કરેલ ફાઇલમાં કન્વર્ટ કરો...',
    fileModeAi: 'AI થી બનાવો',
    fileModeConvert: 'ટેક્સ્ટ કન્વર્ટ',
    generateFileBtn: 'ફાઇલ બનાવો',
    generatingFile: 'ફાઇલ બની રહી છે...',
    downloadFileBtn: 'ડાઉનલોડ',
    previewFileBtn: 'પ્રીવ્યૂ',
    exportAsBtn: 'ફાઇલ ડાઉનલોડ',
    fileReadyLabel: 'ફાઇલ ડાઉનલોડ માટે તૈયાર છે',
    recentFilesTitle: 'બનાવેલી ફાઇલો',
    noFilesYet: 'હજી કોઈ ફાઇલ બનાવી નથી. ઉપર વિષય લખો અથવા ચેટમાં વીરને PDF/Excel/Word બનાવવા કહો.',
    customExtLabel: 'અન્ય એક્સટેન્શન (દા.ત. sql, py, xml)',
  },
  hi: {
    stageMode: '3D व्यू',
    pyramidMode: 'पिरामिड 4x',
    startVoice: 'माइक चालू करें',
    stopVoice: 'माइक बंद करें',
    connecting: 'कनेक्ट हो रहा है...',
    listening: 'सुन रहा है',
    thinking: 'सोच रहा है...',
    speaking: 'बोल रहा है',
    ready: 'तैयार है',
    chat: 'चैट',
    customize: 'स्टाइल',
    hideControls: 'कंट्रोल छुपाएं',
    showControls: 'कंट्रोल दिखाएं',
    hologramForm: 'होलोग्राम आकार',
    formAura: 'औरा',
    formPrism: 'प्रिज़्म',
    formLotus: 'कमल',
    lightColor: 'रोशनी का रंग',
    voiceLabel: 'आवाज़',
    pyramidGuide: 'पिरामिड गाइड',
    pyramidHint: 'अपने मोबाइल स्क्रीन के बीच में पारदर्शी पिरामिड रखें और कमरे की रोशनी कम करें।',
    chatTitle: 'वीर के साथ बातचीत',
    chatPlaceholder: 'हिंदी, गुजराती या अंग्रेजी में लिखें...',
    send: 'भेजें',
    clearChat: 'साफ़ करें',
    welcomeSubtitle: 'नमस्ते! मैं वीर हूँ — सीधे कोई भी सवाल पूछें या "Hi Veer" बोलें।',
    introGreeting: 'नमस्ते! मैं वीर हूँ, बताइए आज क्या बात करें?',
    liveIntroCue: 'केवल एक छोटा वाक्य बोलें: "नमस्ते! मैं वीर हूँ, बताइए आज क्या बात करें?"',
    tapMicHint: 'सीधे बोलें, वीर सुन रहा है',
    micPermissionDenied: 'माइक्रोफ़ोन की अनुमति नहीं मिली। आप चैट से भी बात कर सकते हैं।',
    connectionLost: 'वॉइस कनेक्शन बंद हो गया। कृपया फिर से प्रयास करें।',
    starterPrompts: [
      'अहमदाबाद का आज का लाइव मौसम कैसा है?',
      'आज निफ्टी 50, सोने का भाव और डॉलर रेट क्या है?',
      'आज की भारत की प्रमुख ताज़ा खबरें बताओ',
    ],
    close: 'बंद करें',
    replayAudio: 'फिर से सुनें',
    myVoice: 'मेरी आवाज़',
    myVoiceTitle: 'अपनी खुद की आवाज़ सेट करें',
    matchTab: 'आवाज़ मैच करें',
    cloneTab: 'असली वॉइस क्लोन',
    matchDesc: 'अपनी 5-8 सेकंड की आवाज़ रिकॉर्ड करें — AI आपकी आवाज़ के टोन और पिच को समझकर वीर को आपकी आवाज़ से मैच कर देगा।',
    cloneDesc: 'सहमति और वॉइस सैंपल रिकॉर्ड करके अपनी असली आवाज़ क्लोन करें (Paid API Key आवश्यक है)।',
    recordSample: 'आवाज़ रिकॉर्ड करें',
    stopRecording: 'रिकॉर्डिंग रोकें',
    reRecord: 'फिर रिकॉर्ड करें',
    playSample: 'सुनें',
    samplePrompt: 'पढ़ें: "नमस्ते! यह मेरी खुद की आवाज़ है और मैं वीर को अपनी आवाज़ में सेट करना चाहता हूँ।"',
    consentStep: '1. सहमति रिकॉर्ड करें (अंग्रेज़ी में पढ़ें)',
    consentScript: 'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.',
    sampleStep: '2. अपनी आवाज़ का सैंपल (6-10 सेकंड)',
    applyMyVoice: 'मेरी आवाज़ सेट करें',
    cloneExactVoice: 'असली आवाज़ क्लोन करें',
    analyzingVoice: 'आपकी आवाज़ का विश्लेषण हो रहा है...',
    cloningVoice: 'आपकी आवाज़ क्लोन हो रही है...',
    pitchAdjust: 'आवाज़ का पिच (Pitch)',
    resetVoice: 'डिफ़ॉल्ट आवाज़',
    myVoiceActive: 'मेरी आवाज़',
    paidKeyNote: 'असली वॉइस क्लोनिंग के लिए Settings > Secrets में Paid API Key आवश्यक है। आप अभी "आवाज़ मैच करें" का उपयोग कर सकते हैं!',
    switchToMatch: 'आवाज़ मैच करें उपयोग करें',
    tapToEnableAudio: 'लाइव सुनना चालू करने के लिए स्क्रीन पर एक बार टैप करें',
    micMuted: 'माइक बंद है',
    muteMic: 'माइक बंद करें',
    liveHub: 'लाइव & ज्ञान',
    liveHubTitle: 'लाइव डेटा और ज्ञान भंडार',
    liveFeedsTab: 'लाइव फीड्स',
    knowledgeBaseTab: 'ज्ञान भंडार',
    refreshFeeds: 'रिफ्रेश',
    liveWeatherTitle: 'लाइव मौसम',
    cityPlaceholder: 'शहर का नाम लिखें (जैसे Mumbai, Surat)...',
    liveMarketsTitle: 'लाइव मार्केट और भाव',
    liveNewsTitle: 'आज की ताज़ा खबरें',
    askVeer: 'वीर से पूछें',
    sourcesLabel: 'लाइव स्रोत',
    checkingLiveFeed: 'लाइव डेटा जांचा जा रहा है...',
    customKnowledgeTitle: 'आपका निजी ज्ञान भंडार',
    customKnowledgeDesc: 'यहाँ अपने बिज़नेस, नोट्स या कोई भी जानकारी जोड़ें — वीर तुरंत उसे याद रखकर जवाब देगा।',
    kbTitlePlaceholder: 'विषय का नाम (जैसे मेरी दुकान का समय)',
    kbContentPlaceholder: 'विस्तृत जानकारी यहाँ लिखें...',
    kbCategoryPlaceholder: 'कैटेगरी (वैकल्पिक)',
    addKnowledgeBtn: 'ज्ञान जोड़ें',
    builtinKnowledgeTitle: 'वीर का विस्तृत ज्ञान डेटाबेस (+ लाइव विकिपीडिया और वेब)',
    noCustomKnowledge: 'अभी कोई निजी नोट नहीं जोड़ा गया है।',
    deleteNote: 'हटाएं',
    loadingLiveFeeds: 'लाइव डेटा लोड हो रहा है...',
    locationLabel: 'लोकेशन',
    locationMapTab: 'लोकेशन & मैप',
    enableLocationBtn: 'लोकेशन चालू करें',
    refreshLocationBtn: 'रिफ्रेश',
    turnOffLocationBtn: 'बंद करें',
    locatingLabel: 'लोकेशन खोज रहा है...',
    locationActiveLabel: 'लाइव GPS सक्रिय है',
    locationOffDesc: 'अपने आस-पास की जगहें, लाइव मौसम और रूट जानने के लिए लोकेशन चालू करें। आप इसे कभी भी बंद कर सकते हैं।',
    locationDeniedMsg: 'लोकेशन की अनुमति नहीं मिली। ब्राउज़र सेटिंग्स में Location Allow करके फिर से कोशिश करें।',
    locationUnsupportedMsg: 'इस डिवाइस में GPS लोकेशन सपोर्ट उपलब्ध नहीं है।',
    nearbyTitle: 'आस-पास की जगहें खोजें',
    nearbyPlaceholder: 'जैसे रेस्टोरेंट, अस्पताल, पेट्रोल पंप...',
    openNowOnly: 'अभी खुले',
    directionsTitle: 'लाइव रूट और समय',
    destinationPlaceholder: 'कहाँ जाना है? (जैसे Airport, Railway Station)',
    getDirectionsBtn: 'रूट दिखाएं',
    openInMaps: 'Google Maps में खोलें',
    travelDrive: 'कार',
    travelTwoWheeler: 'बाइक',
    travelWalk: 'पैदल',
    openNowBadge: 'खुला है',
    closedBadge: 'बंद है',
    noPlacesFound: 'आस-पास कोई जगह नहीं मिली। दूसरा नाम खोजें।',
    mapsKeyMissing: 'Google Maps API Key उपलब्ध नहीं है।',
    visualStudio: 'विजुअल',
    visualStudioTitle: 'विजुअल & मल्टीमीडिया स्टूडियो',
    visualPromptPlaceholder: 'क्या बनाना या समझना है? (जैसे सौर मंडल, UPI डायग्राम, SIP vs FD)...',
    renderVisualBtn: 'विजुअल बनाएं',
    renderingVisual: 'विजुअल रेंडर हो रहा है...',
    visualModeAuto: 'ऑटो',
    visualModeIllustration: 'चित्र / SVG',
    visualModeDiagram: 'डायग्राम',
    visualModeChart: 'चार्ट',
    visualModeComparison: 'तुलना',
    visualModeInfographic: 'इन्फोग्राफिक',
    visualHistoryTitle: 'बनाए गए विजुअल्स',
    visualEmptyHint: 'कोई भी विषय लिखें या वीर से सीधे बोलें — चित्र, डायग्राम और चार्ट यहाँ लाइव दिखेंगे।',
    downloadPng: 'PNG डाउनलोड',
    expandVisual: 'बड़ा करें',
    explainVisual: 'वीर समझाएं',
    visualPresets: [
      {
        label: 'सोलर सब्सिडी इन्फोग्राफिक',
        prompt: 'पीएम सूर्य घर मुफ्त बिजली योजना और सोलर सब्सिडी का पूरा इन्फोग्राफिक',
        kind: 'infographic',
      },
      {
        label: 'ISRO मिशन इन्फोग्राफिक',
        prompt: 'ISRO के चंद्रयान-3, आदित्य-L1 और गगनयान मिशन का विजुअल इन्फोग्राफिक',
        kind: 'infographic',
      },
      {
        label: 'SIP vs FD तुलना',
        prompt: 'भारत में म्यूचुअल फंड SIP बनाम बैंक FD की विजुअल तुलना',
        kind: 'comparison',
      },
      {
        label: 'UPI फ्लो डायग्राम',
        prompt: 'UPI पेमेंट सिस्टम कैसे काम करता है इसका इंजीनियरिंग डायग्राम',
        kind: 'diagram',
      },
    ],
    googleApisTab: 'Google APIs',
    googleApisTitle: 'सभी क्षेत्रों के Google Free APIs',
    googleApisSubtitle: 'Google Search, मौसम, AQI, पोलन, सोलर, ऊँचाई, टाइम ज़ोन, मैप्स और Google Books अब सीधे वीर से जुड़े हैं।',
    googleSearchTitle: 'Google Search (सभी क्षेत्र)',
    googleSearchPlaceholder: 'विज्ञान, स्वास्थ्य, कानून, कृषि, कोडिंग या न्यूज़ खोजें...',
    googleEnvTitle: 'AQI, पोलन, ऊँचाई & टाइम ज़ोन',
    checkSolarBtn: 'सोलर चेक',
    googleBooksTitle: 'Google Books (पढ़ाई & किताबें)',
    googleBooksPlaceholder: 'किताब, लेखक या विषय खोजें (जैसे NCERT, Physics)...',
    searchBtn: 'खोजें',
    selfDevSubTab: 'Self-Dev AI',
    kbNotesSubTab: 'ज्ञान नोट्स',
    selfDevTitle: 'वीर Self-Development अनुमति',
    selfDevDesc: 'इसे चालू करने पर वीर बातचीत से खुद नया ज्ञान, व्यवहार के नियम और कस्टम स्किल्स विकसित कर सकेगा — पूरी तरह आपके नियंत्रण में।',
    selfDevPermMemory: 'ऑटो ज्ञान याद रखें',
    selfDevPermRules: 'जवाब स्टाइल सुधारें',
    selfDevPermSkills: 'नई स्किल बनाएं',
    selfDevSafetyNote: 'सुरक्षा सीमा: वीर केवल मेमोरी, नियम और स्किल्स ही अपग्रेड कर सकता है — यह कभी सर्वर कोड या सिस्टम फाइल नहीं बदलता।',
    selfDevEvolveTitle: 'वीर को खुद अपग्रेड करें (Self-Evolve)',
    selfDevGoalPlaceholder: 'वीर को किस क्षेत्र में बेहतर बनाना है? (जैसे बिज़नेस, पढ़ाई, कोडिंग)...',
    selfDevReadyHint: 'वीर आपके लक्ष्य के अनुसार नए नियम और 1-टैप स्किल बनाएगा।',
    selfDevTurnOnHint: 'पहले ऊपर Self-Development अनुमति चालू करें।',
    selfDevRunBtn: 'अपग्रेड चलाएं',
    selfDevEvolving: 'अपग्रेड हो रहा है...',
    selfDevSkillsTitle: 'वीर द्वारा बनाई गई कस्टम स्किल्स',
    selfDevNoSkills: 'अभी कोई कस्टम स्किल नहीं बनी है। ऊपर से अपग्रेड चलाएं या वीर से बोलें।',
    selfDevRunSkill: 'चलाएं',
    selfDevRulesTitle: 'वीर के Self-Developed नियम',
    selfDevNoRules: 'अभी कोई नियम नहीं जोड़ा गया है।',
    selfDevLogTitle: 'अपग्रेड इतिहास',
    selfDevResetAll: 'सब रीसेट करें',
    modeFast: 'फास्ट',
    modeDeep: 'डीप थिंक',
    modeCode: 'कोड स्टूडियो',
    modeResearch: 'डीप रिसर्च',
    newChat: 'नई चैट',
    chatHistory: 'चैट हिस्ट्री',
    attachFile: 'फोटो / फाइल जोड़ें',
    copyReply: 'कॉपी',
    copiedLabel: 'कॉपी हुआ',
    regenerate: 'फिर से लिखें',
    makeVisual: 'विजुअल बनाएं',
    exportChat: 'एक्सपोर्ट .md',
    expandChat: 'फुल स्क्रीन',
    compactChat: 'छोटा करें',
    attachmentsHint: 'फोटो, PDF, कोड या डॉक्यूमेंट अपलोड करें — वीर पढ़कर जवाब देगा',
    noThreadsYet: 'अभी कोई पुरानी चैट नहीं है।',
    deleteThread: 'चैट हटाएं',
    fileTooLargeMsg: 'फाइल बहुत बड़ी है (PDF 6MB, टेक्स्ट/कोड 180KB सीमा)।',
    maxAttachmentsMsg: 'एक संदेश में अधिकतम 3 फाइलें जोड़ी जा सकती हैं।',
    artifactCanvasLabel: 'लाइव आर्टिफैक्ट',
    artifactPreview: 'प्रीव्यू',
    artifactCode: 'कोड',
    artifactOpenBtn: 'आर्टिफैक्ट खोलें',
    artifactIteratePlaceholder: 'इस आर्टिफैक्ट में क्या बदलाव करें? (जैसे डार्क मोड जोड़ें)...',
    artifactUpdateBtn: 'अपडेट',
    thoughtProcessLabel: 'विचार प्रक्रिया (Thinking)',
    projectsTitle: 'वीर प्रोजेक्ट्स (Claude Style)',
    projectsDesc: 'हर प्रोजेक्ट के लिए अलग कस्टम निर्देश और फाइलें जोड़ें — उस प्रोजेक्ट की हर चैट में वीर उन्हें अपने आप याद रखेगा।',
    generalWorkspace: 'सामान्य वर्कस्पेस',
    newProjectBtn: 'नया प्रोजेक्ट',
    projectNameLabel: 'प्रोजेक्ट का नाम',
    projectInstructionsLabel: 'कस्टम निर्देश (System Instructions)',
    projectInstructionsPlaceholder: 'जैसे: हमेशा एक सीनियर इंजीनियर की तरह सरल हिंदी में कोड और उदाहरण दें...',
    projectDocsLabel: 'प्रोजेक्ट डॉक्यूमेंट्स',
    uploadDocBtn: 'फाइल अपलोड',
    addDocBtn: 'डॉक्यूमेंट जोड़ें',
    saveProjectBtn: 'प्रोजेक्ट सेव करें',
    noProjectsYet: 'अभी कोई प्रोजेक्ट नहीं बनाया गया है।',
    styleNormal: 'सामान्य',
    styleConcise: 'संक्षिप्त',
    styleExplanatory: 'विस्तृत',
    styleFormal: 'फॉर्मल',
    formPhoto: 'फोटो',
    changeHoloPhoto: 'फोटो बदलें',
    uploadHoloPhoto: 'नया फोटो चुनें',
    removeHoloPhoto: 'फोटो हटाएं',
    holoEffectNatural: '3D ह्यूमन स्कल्प्चर',
    holoEffectSciFi: 'औरा होलोग्राम',
    holoPhotoHint: 'गैलरी से कोई भी फोटो चुनें — यह 3D औरा ह्यूमन स्कल्प्चर बनकर आपसे बात करेगा।',
    talkingFaceOn: 'बोलता चेहरा चालू',
    talkingFaceOff: 'स्थिर स्कल्प्चर',
    calibratingFace: '3D चेहरा स्कैन हो रहा है...',
    faceRigReady: '3D औरा ह्यूमन लिप-सिंक & ब्लिंक सक्रिय',
    noFaceDetected: 'फोटो में चेहरा नहीं मिला — सामान्य फोटो मोड',
    alignFaceBtn: 'आँख/होंठ सेट करें',
    alignFaceTitle: 'आँखें और होंठ परफेक्ट सेट करें',
    alignFaceHint: 'L, R और होंठ के पिन को खींचकर (Drag) फोटो की ठीक आँखों और होंठों पर रखें।',
    mouthPinLabel: 'होंठ',
    eyeSizeLabel: 'आँख का आकार',
    mouthSizeLabel: 'होंठ की चौड़ाई',
    autoDetectFaceBtn: 'ऑटो AI स्कैन',
    saveFaceAlignBtn: 'सेव करें',
    testTalkFaceBtn: 'टेस्ट करें',
    fileStudio: 'फाइल स्टूडियो',
    fileStudioTitle: 'वीर फाइल जनरेटर',
    fileStudioSubtitle: 'किसी भी जानकारी की PDF, Word, Excel, PPT, HTML, Code या ZIP फाइल बनाएं और तुरंत डाउनलोड करें',
    fileTopicPlaceholder: 'जैसे: भारत के प्रमुख राज्यों की जानकारी PDF, मासिक बजट Excel शीट, या AI प्रेजेंटेशन PPT...',
    filePastePlaceholder: 'यहाँ अपना टेक्स्ट या नोट्स पेस्ट करें और चुने गए फॉर्मेट में बदलें...',
    fileModeAi: 'AI से बनाएं',
    fileModeConvert: 'टेक्स्ट कन्वर्ट',
    generateFileBtn: 'फाइल बनाएं',
    generatingFile: 'फाइल बन रही है...',
    downloadFileBtn: 'डाउनलोड',
    previewFileBtn: 'प्रीव्यू',
    exportAsBtn: 'फाइल डाउनलोड',
    fileReadyLabel: 'फाइल डाउनलोड के लिए तैयार है',
    recentFilesTitle: 'बनाई गई फाइलें',
    noFilesYet: 'अभी कोई फाइल नहीं बनी है। ऊपर विषय लिखें या चैट में वीर से PDF/Excel/Word बनाने को कहें।',
    customExtLabel: 'अन्य एक्सटेंशन (जैसे sql, py, xml)',
  },
  en: {
    stageMode: '3D Stage',
    pyramidMode: 'Pyramid 4x',
    startVoice: 'Unmute Mic',
    stopVoice: 'Mute Mic',
    connecting: 'Connecting...',
    listening: 'Listening',
    thinking: 'Thinking...',
    speaking: 'Speaking',
    ready: 'Ready',
    chat: 'Chat',
    customize: 'Style',
    hideControls: 'Hide Controls',
    showControls: 'Show Controls',
    hologramForm: 'Hologram Form',
    formAura: 'Aura',
    formPrism: 'Prism',
    formLotus: 'Lotus',
    lightColor: 'Projection Light',
    voiceLabel: 'Voice',
    pyramidGuide: 'Pyramid Guide',
    pyramidHint: 'Place a clear hologram pyramid at the center of your phone screen in a dim room.',
    chatTitle: 'Conversation with Veer',
    chatPlaceholder: 'Type in Gujarati, Hindi, or English...',
    send: 'Send',
    clearChat: 'Clear',
    welcomeSubtitle: 'Hi, I am Veer — just speak your question directly or say "Hi Veer".',
    introGreeting: 'Hi, I am Veer! What shall we talk about?',
    liveIntroCue: 'Say only: "Hi, I am Veer! What shall we talk about?"',
    tapMicHint: 'Speak directly — Veer is listening',
    micPermissionDenied: 'Microphone access was blocked. You can still talk with Veer using text chat.',
    connectionLost: 'Voice connection closed. Tap Unmute Mic to reconnect.',
    starterPrompts: [
      'What is the live weather in Ahmedabad right now?',
      'Give me live NIFTY 50, Gold price in India, and USD/INR rate',
      'What are today’s top breaking headlines in Gujarat & India?',
    ],
    close: 'Close',
    replayAudio: 'Replay',
    myVoice: 'My Voice',
    myVoiceTitle: 'Set Your Own Voice',
    matchTab: 'Match My Voice',
    cloneTab: 'Exact Voice Clone',
    matchDesc: 'Record 5-8 seconds of your voice — AI analyzes your tone, timbre, and pitch to match Veer to your voice immediately.',
    cloneDesc: 'Record a consent phrase and voice sample to replicate your exact voice (requires a Paid API key).',
    recordSample: 'Record Voice',
    stopRecording: 'Stop Recording',
    reRecord: 'Re-record',
    playSample: 'Listen',
    samplePrompt: 'Read aloud: "Hello! This is my own voice and I want Veer to speak in a voice that sounds just like me."',
    consentStep: '1. Record Consent Phrase (read aloud)',
    consentScript: 'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.',
    sampleStep: '2. Record Your Voice Sample (6-10 sec)',
    applyMyVoice: 'Set My Voice',
    cloneExactVoice: 'Clone Exact Voice',
    analyzingVoice: 'Analyzing your voice profile...',
    cloningVoice: 'Creating your voice clone...',
    pitchAdjust: 'Voice Pitch',
    resetVoice: 'Default Voice',
    myVoiceActive: 'My Voice',
    paidKeyNote: 'Exact voice replication requires a Paid API key in Settings > Secrets. You can use Match My Voice right now on the free tier!',
    switchToMatch: 'Use Match My Voice',
    tapToEnableAudio: 'Tap anywhere once to unlock live audio',
    micMuted: 'Mic Muted',
    muteMic: 'Mute Mic',
    liveHub: 'Live & KB',
    liveHubTitle: 'Live Feeds & Knowledge Base',
    liveFeedsTab: 'Live Feeds',
    knowledgeBaseTab: 'Knowledge Base',
    refreshFeeds: 'Refresh',
    liveWeatherTitle: 'Live Weather',
    cityPlaceholder: 'Enter city name (e.g. Surat, Rajkot)...',
    liveMarketsTitle: 'Live Markets & Rates',
    liveNewsTitle: 'Breaking Headlines',
    askVeer: 'Ask Veer',
    sourcesLabel: 'Live Sources',
    checkingLiveFeed: 'Checking live data...',
    customKnowledgeTitle: 'Your Custom Knowledge Base',
    customKnowledgeDesc: 'Add your business info, study notes, or custom facts — Veer immediately knows and uses them in live voice and chat.',
    kbTitlePlaceholder: 'Topic title (e.g. My Shop Timings)',
    kbContentPlaceholder: 'Write detailed facts or notes here...',
    kbCategoryPlaceholder: 'Category (optional)',
    addKnowledgeBtn: 'Add Knowledge',
    builtinKnowledgeTitle: 'Veer Detailed Knowledge Base (+ Live Wikipedia & Web)',
    noCustomKnowledge: 'No custom knowledge notes added yet.',
    deleteNote: 'Delete',
    loadingLiveFeeds: 'Loading real-time feeds...',
    locationLabel: 'Location',
    locationMapTab: 'Location & Map',
    enableLocationBtn: 'Enable Location',
    refreshLocationBtn: 'Refresh',
    turnOffLocationBtn: 'Turn Off',
    locatingLabel: 'Locating GPS...',
    locationActiveLabel: 'Live GPS Active',
    locationOffDesc: 'Enable live GPS so Veer can find nearby places, local weather, and live traffic routes. You can turn it off anytime.',
    locationDeniedMsg: 'Location access was denied. Please allow Location in browser settings and try again.',
    locationUnsupportedMsg: 'Geolocation is not supported on this device.',
    nearbyTitle: 'Find Nearby Places',
    nearbyPlaceholder: 'e.g. Restaurants, Hospital, ATM...',
    openNowOnly: 'Open now',
    directionsTitle: 'Live Route & Traffic ETA',
    destinationPlaceholder: 'Where to? (e.g. Airport, Railway Station)',
    getDirectionsBtn: 'Get Route',
    openInMaps: 'Open in Google Maps',
    travelDrive: 'Drive',
    travelTwoWheeler: '2-Wheeler',
    travelWalk: 'Walk',
    openNowBadge: 'Open',
    closedBadge: 'Closed',
    noPlacesFound: 'No nearby places matched your search.',
    mapsKeyMissing: 'Google Maps API key is unavailable.',
    visualStudio: 'Visuals',
    visualStudioTitle: 'Visual & Multimedia Studio',
    visualPromptPlaceholder: 'Describe an illustration, diagram, chart, or comparison...',
    renderVisualBtn: 'Render Visual',
    renderingVisual: 'Rendering visual...',
    visualModeAuto: 'Auto',
    visualModeIllustration: 'Artwork',
    visualModeDiagram: 'Diagram',
    visualModeChart: 'Chart',
    visualModeComparison: 'Compare',
    visualModeInfographic: 'Infographic',
    visualHistoryTitle: 'Rendered Visuals',
    visualEmptyHint: 'Ask Veer aloud or type any concept here — interactive illustrations, diagrams, and charts render live.',
    downloadPng: 'Download PNG',
    expandVisual: 'Expand',
    explainVisual: 'Explain with Veer',
    visualPresets: [
      {
        label: 'Solar Subsidy Infographic',
        prompt: 'Complete visual infographic of PM Surya Ghar Rooftop Solar Subsidy in India',
        kind: 'infographic',
      },
      {
        label: 'ISRO Missions Infographic',
        prompt: 'Visual infographic of ISRO Chandrayaan-3, Aditya-L1 and Gaganyaan milestones',
        kind: 'infographic',
      },
      {
        label: 'SIP vs FD Compare',
        prompt: 'Side-by-side visual comparison of Mutual Fund SIP vs Fixed Deposit in India',
        kind: 'comparison',
      },
      {
        label: 'UPI Flow Diagram',
        prompt: 'Engineering architecture flowchart of how a UPI instant payment works end to end',
        kind: 'diagram',
      },
    ],
    googleApisTab: 'Google APIs',
    googleApisTitle: 'All-Field Google Free APIs',
    googleApisSubtitle: 'Google Search Grounding, Weather, Air Quality, Pollen, Solar, Elevation, Time Zone, Maps, and Google Books are live in Veer.',
    googleSearchTitle: 'Google Search Grounding (All Fields)',
    googleSearchPlaceholder: 'Ask across science, health, law, coding, finance, exams...',
    googleEnvTitle: 'AQI, Pollen, Elevation & Time Zone',
    checkSolarBtn: 'Solar Check',
    googleBooksTitle: 'Google Books (Study & Literature)',
    googleBooksPlaceholder: 'Search books, authors, textbooks (e.g. Clean Code, NCERT)...',
    searchBtn: 'Search',
    selfDevSubTab: 'Self-Dev AI',
    kbNotesSubTab: 'Knowledge Notes',
    selfDevTitle: 'Veer Self-Development Permission',
    selfDevDesc: 'Allow Veer to autonomously learn new facts, tune its own response style, and build reusable custom skills — with full user control and 1-tap rollback.',
    selfDevPermMemory: 'Auto-Learn Memory',
    selfDevPermRules: 'Self-Tune Rules',
    selfDevPermSkills: 'Build Custom Skills',
    selfDevSafetyNote: 'Safety boundary: Sandboxed strictly to Memory, Behavior Rules, and Custom Skills — Veer never modifies server code or runs system commands.',
    selfDevEvolveTitle: 'Run Self-Reflection & Upgrade',
    selfDevGoalPlaceholder: 'What should Veer improve? (e.g. Gujarat business, coding, exams)...',
    selfDevReadyHint: 'Veer will analyze your goal and generate tailored rules & 1-tap skills.',
    selfDevTurnOnHint: 'Enable Self-Development Permission above first.',
    selfDevRunBtn: 'Self-Evolve Now',
    selfDevEvolving: 'Evolving...',
    selfDevSkillsTitle: 'Veer Self-Created Skills',
    selfDevNoSkills: 'No custom skills created yet. Run Self-Evolve above or ask Veer aloud.',
    selfDevRunSkill: 'Run Skill',
    selfDevRulesTitle: 'Active Self-Developed Rules',
    selfDevNoRules: 'No self-developed behavior rules yet.',
    selfDevLogTitle: 'Evolution Log',
    selfDevResetAll: 'Reset All',
    modeFast: 'Fast',
    modeDeep: 'Deep Think',
    modeCode: 'Code',
    modeResearch: 'Research',
    newChat: 'New Chat',
    chatHistory: 'Chats',
    attachFile: 'Attach photo or file',
    copyReply: 'Copy',
    copiedLabel: 'Copied',
    regenerate: 'Regenerate',
    makeVisual: 'Make Visual',
    exportChat: 'Export .md',
    expandChat: 'Expand',
    compactChat: 'Compact',
    attachmentsHint: 'Upload photos, PDFs, code, or docs — Veer reads & analyzes them',
    noThreadsYet: 'No saved chats yet.',
    deleteThread: 'Delete chat',
    fileTooLargeMsg: 'File is too large (max 6MB for PDF, 180KB for text/code).',
    maxAttachmentsMsg: 'You can attach up to 3 files per message.',
    artifactCanvasLabel: 'Live Artifact',
    artifactPreview: 'Preview',
    artifactCode: 'Code',
    artifactOpenBtn: 'Open Artifact',
    artifactIteratePlaceholder: 'Refine this artifact (e.g. add dark mode or export button)...',
    artifactUpdateBtn: 'Update',
    thoughtProcessLabel: 'Thought process',
    projectsTitle: 'Veer Projects',
    projectsDesc: 'Create dedicated workspaces with persistent custom instructions and reference documents — applied automatically across every chat in the project.',
    generalWorkspace: 'General Workspace',
    newProjectBtn: 'New Project',
    projectNameLabel: 'Project Name',
    projectInstructionsLabel: 'Custom Instructions',
    projectInstructionsPlaceholder: 'e.g. Act as a senior product architect. Be direct, test edge cases, and output clean code...',
    projectDocsLabel: 'Project Knowledge',
    uploadDocBtn: 'Upload File',
    addDocBtn: 'Add Document',
    saveProjectBtn: 'Save Project',
    noProjectsYet: 'No custom projects yet.',
    styleNormal: 'Normal',
    styleConcise: 'Concise',
    styleExplanatory: 'Explanatory',
    styleFormal: 'Formal',
    formPhoto: 'Photo',
    changeHoloPhoto: 'Change Photo',
    uploadHoloPhoto: 'Choose Photo',
    removeHoloPhoto: 'Remove',
    holoEffectNatural: '3D Human Sculpture',
    holoEffectSciFi: 'Aura Hologram',
    holoPhotoHint: 'Choose any human portrait — Veer sculpts it into a live 3D Aura bust with blinking & lip-sync.',
    talkingFaceOn: 'Talking Face On',
    talkingFaceOff: 'Static Bust',
    calibratingFace: 'Sculpting 3D face...',
    faceRigReady: '3D Aura Bust Lip-Sync & Blink Live',
    noFaceDetected: 'No face detected — standard photo mode',
    alignFaceBtn: 'Align Eyes/Lips',
    alignFaceTitle: 'Align Eyes & Lips',
    alignFaceHint: 'Drag L, R, and Mouth pins directly onto the eyes and lips for pixel-perfect blink & lip-sync.',
    mouthPinLabel: 'Lips',
    eyeSizeLabel: 'Eye Size',
    mouthSizeLabel: 'Mouth Width',
    autoDetectFaceBtn: 'Auto AI Scan',
    saveFaceAlignBtn: 'Save Alignment',
    testTalkFaceBtn: 'Test Talk',
    fileStudio: 'File Studio',
    fileStudioTitle: 'Veer File Generator',
    fileStudioSubtitle: 'Create and download any file format — PDF, Word, Excel, PowerPoint, CSV, JSON, HTML, Code, or ZIP',
    fileTopicPlaceholder: 'e.g. Complete guide on Gujarat districts in PDF, monthly budget Excel sheet, or 7-slide solar energy PPT...',
    filePastePlaceholder: 'Paste any notes, report, data, or code here to convert directly into your selected file format...',
    fileModeAi: 'Generate with AI',
    fileModeConvert: 'Convert Text',
    generateFileBtn: 'Generate File',
    generatingFile: 'Generating file...',
    downloadFileBtn: 'Download',
    previewFileBtn: 'Preview',
    exportAsBtn: 'Download File',
    fileReadyLabel: 'File ready to download',
    recentFilesTitle: 'Generated Files',
    noFilesYet: 'No files generated yet. Enter a topic above or ask Veer in chat/voice to create any PDF, Word, Excel, or PPT file.',
    customExtLabel: 'Custom extension (e.g. sql, py, xml)',
  },
};
