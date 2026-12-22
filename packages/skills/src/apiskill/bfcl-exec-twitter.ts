// Reference executor for upstream `TwitterAPI`
// (`func_source_code/posting_api.py` at commit 6ea5797).
//
// Tweets, comments and retweets keep Python dict typing through `Map` keys:
// tweet ids loaded from scenarios are `int` keys (upstream converts them with
// `int(k)`), comments keep the JSON string keys they were loaded with and new
// comments use the integer id as a distinct key. Scenario containers are
// adopted by reference like the upstream `scenario.get(...)` assignments.

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { PyFloat, pyStr } from './py-runtime.js';

interface Tweet {
  id: number;
  username: string;
  content: unknown;
  tags: unknown[];
  mentions: unknown[];
  [key: string]: unknown;
}

interface Comment {
  username: string;
  content: unknown;
  [key: string]: unknown;
}

const SHARED_TAGS: unknown[] = [];
const SHARED_MENTIONS: unknown[] = [];

/** Normalize a call argument to the Python dict key it would hash as. */
const pyKey = (value: unknown): unknown => {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === 'boolean') return Number(value);
  return value;
};
const lower = (value: unknown): string => String(value).toLowerCase();

export class TwitterAPI extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    authenticate_twitter: [['username', 'password']],
    posting_get_login_status: [[]],
    post_tweet: [['content', 'tags', 'mentions'], { tags: SHARED_TAGS, mentions: SHARED_MENTIONS }],
    retweet: [['tweet_id']],
    comment: [['tweet_id', 'comment_content']],
    mention: [['tweet_id', 'mentioned_usernames']],
    follow_user: [['username_to_follow']],
    list_all_following: [[]],
    unfollow_user: [['username_to_unfollow']],
    get_tweet: [['tweet_id']],
    get_user_tweets: [['username']],
    search_tweets: [['keyword']],
    get_tweet_comments: [['tweet_id']],
    get_user_stats: [['username']],
  });

  username!: string;
  password!: string;
  authenticated!: boolean;
  tweets!: Map<unknown, Tweet>;
  comments!: Map<unknown, Comment[]>;
  retweets!: Map<string, unknown[]>;
  following_list!: string[];
  tweet_counter!: number;

  _loadScenario(scenario: Record<string, unknown>, _longContext?: boolean): void {
    this.username = (Object.prototype.hasOwnProperty.call(scenario, 'username')
      ? scenario.username : 'john') as string;
    this.password = (Object.prototype.hasOwnProperty.call(scenario, 'password')
      ? scenario.password : 'john123') as string;
    this.authenticated = (Object.prototype.hasOwnProperty.call(scenario, 'authenticated')
      ? scenario.authenticated : false) as boolean;
    const tweets = (Object.prototype.hasOwnProperty.call(scenario, 'tweets')
      ? scenario.tweets : {}) as Record<string, Tweet>;
    this.tweets = new Map();
    for (const [key, value] of Object.entries(tweets)) this.tweets.set(Number.parseInt(key, 10), value);
    this.comments = new Map();
    const comments = (Object.prototype.hasOwnProperty.call(scenario, 'comments')
      ? scenario.comments : {}) as Record<string, Comment[]>;
    for (const [key, value] of Object.entries(comments)) this.comments.set(key, value);
    this.retweets = new Map();
    const retweets = (Object.prototype.hasOwnProperty.call(scenario, 'retweets')
      ? scenario.retweets : {}) as Record<string, unknown[]>;
    for (const [key, value] of Object.entries(retweets)) this.retweets.set(key, value);
    this.following_list = (Object.prototype.hasOwnProperty.call(scenario, 'following_list')
      ? scenario.following_list : ['alice', 'bob']) as string[];
    this.tweet_counter = (Object.prototype.hasOwnProperty.call(scenario, 'tweet_counter')
      ? scenario.tweet_counter : 0) as number;
  }

  tweetIdKey(tweetId: unknown): unknown {
    return pyKey(tweetId);
  }

  authenticate_twitter(username: string, password: string): Record<string, unknown> {
    if (username === this.username && password === this.password) {
      this.authenticated = true;
      return { authentication_status: true };
    }
    return { authentication_status: false };
  }

  posting_get_login_status(): Record<string, unknown> {
    return { login_status: Boolean(this.authenticated) };
  }

  post_tweet(
    content: unknown,
    tags: unknown[] = SHARED_TAGS,
    mentions: unknown[] = SHARED_MENTIONS,
  ): Tweet | Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before posting.' };
    }
    const tweet: Tweet = {
      id: this.tweet_counter, username: this.username, content, tags, mentions,
    };
    this.tweets.set(this.tweetIdKey(this.tweet_counter), tweet);
    this.tweet_counter += 1;
    return tweet;
  }

  retweet(tweetId: unknown): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before retweeting.' };
    }
    const key = this.tweetIdKey(tweetId);
    if (!this.tweets.has(key)) return { error: `Tweet with ID ${pyStr(tweetId)} not found.` };
    if (!this.retweets.has(this.username)) this.retweets.set(this.username, []);
    const list = this.retweets.get(this.username)!;
    if (list.includes(key)) return { retweet_status: 'Already retweeted' };
    list.push(key);
    return { retweet_status: 'Successfully retweeted' };
  }

  comment(tweetId: unknown, commentContent: unknown): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before commenting.' };
    }
    if (!this.tweets.has(this.tweetIdKey(tweetId))) {
      return { error: `Tweet with ID ${pyStr(tweetId)} not found.` };
    }
    const key = pyKey(tweetId);
    if (!this.comments.has(key)) this.comments.set(key, []);
    this.comments.get(key)!.push({ username: this.username, content: commentContent });
    return { comment_status: 'Comment added successfully' };
  }

  mention(tweetId: unknown, mentionedUsernames: unknown[]): Record<string, unknown> {
    const key = this.tweetIdKey(tweetId);
    if (!this.tweets.has(key)) return { error: `Tweet with ID ${pyStr(tweetId)} not found.` };
    this.tweets.get(key)!.mentions.push(...mentionedUsernames);
    return { mention_status: 'Users mentioned successfully' };
  }

  follow_user(usernameToFollow: string): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before following.' };
    }
    if (this.following_list.includes(usernameToFollow)) return { follow_status: false };
    this.following_list.push(usernameToFollow);
    return { follow_status: true };
  }

  list_all_following(): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before listing following.' };
    }
    return { following_list: this.following_list };
  }

  unfollow_user(usernameToUnfollow: string): Record<string, unknown> {
    if (!this.authenticated) {
      return { error: 'User not authenticated. Please authenticate before unfollowing.' };
    }
    const index = this.following_list.indexOf(usernameToUnfollow);
    if (index === -1) return { unfollow_status: false };
    this.following_list.splice(index, 1);
    return { unfollow_status: true };
  }

  get_tweet(tweetId: unknown): Tweet | Record<string, unknown> {
    const key = this.tweetIdKey(tweetId);
    if (!this.tweets.has(key)) return { error: `Tweet with ID ${pyStr(tweetId)} not found.` };
    return this.tweets.get(key)!;
  }

  get_user_tweets(username: string): Tweet[] {
    return [...this.tweets.values()].filter((tweet) => tweet.username === username);
  }

  search_tweets(keyword: unknown): Tweet[] {
    const needle = lower(keyword);
    return [...this.tweets.values()].filter((tweet) => (
      lower(tweet.content).includes(needle)
      || tweet.tags.some((tag) => lower(tag) === needle)
    ));
  }

  get_tweet_comments(tweetId: unknown): Comment[] | Record<string, unknown> {
    if (!this.tweets.has(this.tweetIdKey(tweetId))) {
      return { error: `Tweet with ID ${pyStr(tweetId)} not found.` };
    }
    return this.comments.get(pyKey(tweetId)) ?? [];
  }

  get_user_stats(username: string): Record<string, unknown> {
    const tweetCount = [...this.tweets.values()].filter((tweet) => tweet.username === username).length;
    const followingCount = username === this.username ? this.following_list.length : 0;
    const retweetCount = (this.retweets.get(username) ?? []).length;
    return { tweet_count: tweetCount, following_count: followingCount, retweet_count: retweetCount };
  }

  override stateView(): Record<string, unknown> {
    return {
      username: this.username,
      password: this.password,
      authenticated: this.authenticated,
      tweets: this.tweets,
      comments: this.comments,
      retweets: this.retweets,
      following_list: this.following_list,
      tweet_counter: this.tweet_counter,
    };
  }
}
