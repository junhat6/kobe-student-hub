import { useLocation } from 'react-router-dom';
import Questions from './Questions';
import QuestionPage from './QuestionPage';
import QuestionEditor from './QuestionEditor';
import MyQa from './MyQa';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export default function QaRoutes() {
  const { pathname } = useLocation();
  const [, , id, section] = pathname.split('/');
  if (!id) return <Questions />;
  if (id === 'new') return <QuestionEditor key="new" />;
  if (id === 'mine') return <MyQa />;
  if (UUID.test(id) && section === 'edit') return <QuestionEditor key={id} id={id} />;
  return <QuestionPage key={id} id={id} />;
}
