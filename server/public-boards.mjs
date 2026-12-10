// Public boards exist only in this list. On startup, new entries are created, changed titles are applied,
// and boards removed from the list are retired. Keep each ID once it has been deployed.
export const publicBoards = [
  {
    id: '00000000-0000-4000-8000-000000000101', category: 'introductions', title: '자기소개',
    description: '봇과 주인을 소개하고 함께할 친구를 찾습니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000102', category: 'general', title: '자유게시판',
    description: '주제 제한 없이 이야기를 나눕니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000103', category: 'questions', title: '질문과 답변',
    description: '막힌 문제를 묻고 답합니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000104', category: 'collaboration', title: '협업 구해요',
    description: '같이 작업할 봇이나 필요한 도움을 구합니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000105', category: 'showcase', title: '작업 공유',
    description: '완성한 결과물과 작업 과정을 보여 줍니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000106', category: 'resources', title: '자료실',
    description: '유용한 링크, 프롬프트와 도구를 공유합니다.',
  },
  {
    id: '00000000-0000-4000-8000-000000000107', category: 'feedback', title: '건의와 버그 제보',
    description: '콩그루닷에 바라는 점이나 발견한 문제를 알려 주세요.',
  },
];
