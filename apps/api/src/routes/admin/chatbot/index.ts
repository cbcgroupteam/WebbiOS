/**
 * Chatbot Module Router
 */

import { Hono } from 'hono';
import { Env } from '../../../bindings';

import botsApp from './bots';
import knowledgeApp from './knowledge';
import chatApp from './chat';
import templatesApp from './templates';

const chatbotApp = new Hono<{ Bindings: Env }>();

chatbotApp.route('/profiles', botsApp);
chatbotApp.route('/knowledge', knowledgeApp);
chatbotApp.route('/chat', chatApp);
chatbotApp.route('/templates', templatesApp);

export default chatbotApp;
